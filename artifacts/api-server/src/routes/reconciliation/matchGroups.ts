import { Router, type IRouter, type Response } from "express";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { asyncHandler } from "../../lib/helpers";
import { getAppUser } from "../../lib/appRequest";
import { requireFinance } from "../../lib/financeGuard";
import {
  deriveReconciliationMatchStatus,
  hasReconciliationCodingMismatch,
  isQboTodoOpen,
  type ReconciliationMatchTotals,
} from "../../lib/reconciliationMatchStatus";
import { giftAllocationCodingPreview } from "../../lib/revenueCoding";

const router: IRouter = Router();

type MemberSource = "bank_transaction" | "qbo_record" | "stripe_payout" | "stripe_charge" | "gift";
type MatchRow = {
  group_id: string | null;
  group_note: string | null;
  not_fundraising_reason: string | null;
  source_type: MemberSource;
  source_id: string;
  amount: string | null;
  occurred_on: string | null;
  label: string | null;
  off_books: boolean;
  fee_amount: string | null;
  refund_amount: string | null;
  entity_id: string | null;
  object_code: string | null;
  revenue_location: string | null;
  revenue_class: string | null;
};

type MatchGroup = {
  id: string;
  explicit: boolean;
  note: string | null;
  notFundraisingReason: string | null;
  needsReview: boolean;
  members: Array<{
    sourceType: MemberSource;
    sourceId: string;
    amount: number;
    occurredOn: string | null;
    label: string | null;
    offBooks: boolean;
    feeAmount: number;
    refundAmount: number;
    coding: {
      entityId: string | null;
      objectCode: string | null;
      revenueLocation: string | null;
      revenueClass: string | null;
    };
  }>;
  derived: ReturnType<typeof deriveReconciliationMatchStatus>;
};

const sourceTypes = new Set<MemberSource>([
  "bank_transaction",
  "qbo_record",
  "stripe_payout",
  "stripe_charge",
  "gift",
]);

function stringBody(value: unknown, maxLength = 10_000): string | null {
  return typeof value === "string" && value.trim().length <= maxLength
    ? value.trim()
    : null;
}

function sourceTypeBody(value: unknown): MemberSource | null {
  return typeof value === "string" && sourceTypes.has(value as MemberSource)
    ? value as MemberSource
    : null;
}

async function groupExists(id: string): Promise<boolean> {
  const result = await db.execute<{ id: string }>(sql`
    SELECT id FROM reconciliation_groups
    WHERE id = ${id} AND archived_at IS NULL
    LIMIT 1
  `);
  return result.rows.length > 0;
}

function numberOf(value: string | number | null): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function textArray(values: string[]) {
  return values.length === 0
    ? sql`ARRAY[]::text[]`
    : sql`ARRAY[${sql.join(values.map((value) => sql`${value}`), sql`, `)}]::text[]`;
}

/**
 * The first read-side implementation intentionally builds a single normalized
 * evidence universe before deriving statuses. Explicit groups collapse their
 * members; an unclaimed row becomes a stable implicit one-member group.
 *
 * Stripe charge fees are represented through their charge net in the expected
 * bank side. Portal/manual adjustments are read from group adjustments below.
 */
type LoadGroupsOptions = { from?: string | null; to?: string | null };

async function loadGroups(options: LoadGroupsOptions = {}): Promise<MatchGroup[]> {
  const result = await db.execute<MatchRow>(sql`
    WITH source_rows AS (
      SELECT 'bank_transaction'::reconciliation_group_member_source_type AS source_type,
             bt.id AS source_id, bt.deposit::text AS amount, bt.txn_date::text AS occurred_on,
              COALESCE(bt.payee, bt.memo, bt.ref_no) AS label, false AS off_books,
              NULL::numeric AS fee_amount, NULL::numeric AS refund_amount,
              NULL::text AS entity_id, NULL::text AS object_code,
              NULL::text AS revenue_location, NULL::text AS revenue_class
      FROM bank_transactions bt
      WHERE bt.source = 'bank_csv_export' AND bt.deposit > 0
      UNION ALL
      SELECT 'qbo_record'::reconciliation_group_member_source_type, sp.id,
             sp.amount::text, sp.date_received::text,
              COALESCE(sp.payer_name, sp.line_description, sp.raw_reference), false,
              NULL::numeric, NULL::numeric, sp.entity_id,
              COALESCE(sp.object_code_override, sp.object_code),
              COALESCE(sp.revenue_location_override, sp.revenue_location),
              COALESCE(sp.revenue_class_override, sp.revenue_class)
      FROM staged_payments sp
      WHERE sp.split_parent_id IS NULL
      UNION ALL
      SELECT 'stripe_payout'::reconciliation_group_member_source_type, sp.id,
              sp.amount::text, sp.arrival_date::text, sp.id, false,
              sp.fee_total, sp.refund_total, NULL::text, NULL::text, NULL::text, NULL::text
      FROM stripe_payouts sp
      UNION ALL
      SELECT 'stripe_charge'::reconciliation_group_member_source_type, sc.id,
             sc.gross_amount::text, sc.date_received::text,
              COALESCE(sc.payer_name, sc.description), false,
              sc.fee_amount, sc.amount_refunded, sc.entity_id, NULL::text, NULL::text, NULL::text
      FROM stripe_staged_charges sc
      UNION ALL
      SELECT 'gift'::reconciliation_group_member_source_type, g.id,
             g.amount::text, g.date_received::text, g.name,
             (
               EXISTS (SELECT 1 FROM gift_allocations ga WHERE ga.gift_id = g.id)
               AND NOT EXISTS (
                 SELECT 1
                 FROM gift_allocations ga
                 LEFT JOIN entities e ON e.id = ga.entity_id
                 WHERE ga.gift_id = g.id
                   AND (ga.entity_id IS NULL OR COALESCE(e.expects_payment, true))
               )
              ) AS off_books,
              NULL::numeric, NULL::numeric, NULL::text, NULL::text, NULL::text, NULL::text
      FROM gifts_and_payments g
      WHERE g.archived_at IS NULL AND g.loan_or_grant = 'grant'
    )
    SELECT rgm.group_id, rg.note AS group_note, rg.not_fundraising_reason,
           sr.source_type, sr.source_id, sr.amount, sr.occurred_on, sr.label, sr.off_books,
           sr.fee_amount::text, sr.refund_amount::text, sr.entity_id, sr.object_code,
           sr.revenue_location, sr.revenue_class
    FROM source_rows sr
    LEFT JOIN reconciliation_group_members rgm
      ON rgm.source_type = sr.source_type
     AND rgm.source_id = sr.source_id
     AND rgm.archived_at IS NULL
    LEFT JOIN reconciliation_groups rg
      ON rg.id = rgm.group_id AND rg.archived_at IS NULL
  `);

  const groups = new Map<string, Omit<MatchGroup, "derived">>();
  for (const row of result.rows) {
    const explicit = !!row.group_id;
    const id = row.group_id ?? `implicit:${row.source_type}:${row.source_id}`;
    const group = groups.get(id) ?? {
      id,
      explicit,
      note: row.group_note,
      notFundraisingReason: row.not_fundraising_reason,
      needsReview: false,
      members: [],
    };
    group.members.push({
      sourceType: row.source_type,
      sourceId: row.source_id,
      amount: numberOf(row.amount),
      occurredOn: row.occurred_on,
      label: row.label,
      offBooks: row.off_books,
      feeAmount: numberOf(row.fee_amount),
      refundAmount: numberOf(row.refund_amount),
      coding: {
        entityId: row.entity_id,
        objectCode: row.object_code,
        revenueLocation: row.revenue_location,
        revenueClass: row.revenue_class,
      },
    });
    groups.set(id, group);
  }

  const adjustmentRows = await db.execute<{ group_id: string; amount: string; kind: string }>(sql`
    SELECT group_id, amount::text, kind::text
    FROM reconciliation_group_adjustments
    WHERE archived_at IS NULL
  `);
  const adjustments = new Map<string, { fees: number; explainedBankPortions: number }>();
  for (const row of adjustmentRows.rows) {
    const totals = adjustments.get(row.group_id) ?? { fees: 0, explainedBankPortions: 0 };
    if (row.kind === "not_fundraising_portion") {
      totals.explainedBankPortions += numberOf(row.amount);
    } else {
      totals.fees += numberOf(row.amount);
    }
    adjustments.set(row.group_id, totals);
  }
  const reviewRows = await db.execute<{ group_id: string }>(sql`
    SELECT group_id
    FROM reconciliation_group_conversion_reviews
    WHERE kind = 'needs_review_exclusion_with_gift'
  `);
  const groupsNeedingReview = new Set(reviewRows.rows.map((row) => row.group_id));
  for (const group of groups.values()) {
    group.needsReview = groupsNeedingReview.has(group.id);
  }
  const donorboxFeeRows = await db.execute<{ group_id: string; amount: string }>(sql`
    SELECT member.group_id, COALESCE(SUM(dd.processing_fee), 0)::text AS amount
    FROM reconciliation_group_members member
    JOIN payment_units pu ON pu.gift_id = member.source_id
    JOIN donorbox_donations dd ON dd.id = pu.donorbox_donation_id
    WHERE member.archived_at IS NULL
      AND member.source_type = 'gift'
      AND pu.stripe_charge_id IS NULL
      AND pu.source_staged_payment_id IS NULL
      AND dd.donation_type IS DISTINCT FROM 'stripe'
    GROUP BY member.group_id
  `);
  const donorboxFees = new Map(donorboxFeeRows.rows.map((row) => [row.group_id, numberOf(row.amount)]));

  const allocationsByGift = new Map<string, Array<{
    entityId: string | null;
    coding: Awaited<ReturnType<typeof giftAllocationCodingPreview>>;
  }>>();
  const giftIds = [...new Set([...groups.values()].flatMap((group) =>
    group.members.filter((member) => member.sourceType === "gift").map((member) => member.sourceId),
  ))];
  for (const giftId of giftIds) {
    const allocationRows = await db.execute<{ id: string; entity_id: string | null }>(sql`
      SELECT id, entity_id FROM gift_allocations WHERE gift_id = ${giftId}
    `);
    allocationsByGift.set(giftId, await Promise.all(
      allocationRows.rows.map(async (allocation) => ({
        entityId: allocation.entity_id,
        coding: await giftAllocationCodingPreview(allocation.id),
      })),
    ));
  }

  return [...groups.values()]
    .filter((group) => {
      const dates = group.members.map((member) => member.occurredOn).filter((date): date is string => !!date);
      return (!options.from || dates.some((date) => date >= options.from!))
        && (!options.to || dates.some((date) => date <= options.to!));
    })
    .map((group) => {
    const gifts = group.members.filter((member) => member.sourceType === "gift");
    const payouts = group.members.filter((member) => member.sourceType === "stripe_payout");
    const stripeFeesAndRefunds = payouts.length > 0
      ? payouts.reduce((sum, member) => sum + member.feeAmount + member.refundAmount, 0)
      : group.members
        .filter((member) => member.sourceType === "stripe_charge")
        .reduce((sum, member) => sum + member.feeAmount + member.refundAmount, 0);
    const allocationCoding = gifts.flatMap((gift) =>
      (allocationsByGift.get(gift.sourceId) ?? []).filter((allocation) => !!allocation.coding),
    ).map((allocation) => ({
      entityId: allocation.entityId,
      objectCode: allocation.coding!.objectCode,
      revenueLocation: allocation.coding!.location,
      revenueClass: allocation.coding!.revenueClass,
    }));
    const qboCoding = group.members
      .filter((member) => member.sourceType === "qbo_record")
      .map((member) => member.coding);
    const totals: ReconciliationMatchTotals = {
      bankTotal: group.members
        .filter((member) => member.sourceType === "bank_transaction")
        .reduce((sum, member) => sum + member.amount, 0),
      quickbooksTotal: group.members
        .filter((member) => member.sourceType === "qbo_record")
        .reduce((sum, member) => sum + member.amount, 0),
      giftTotal: gifts.reduce((sum, member) => sum + member.amount, 0),
       feeAdjustments:
         stripeFeesAndRefunds +
         (donorboxFees.get(group.id) ?? 0) +
         (adjustments.get(group.id)?.fees ?? 0),
       explainedBankPortions:
         adjustments.get(group.id)?.explainedBankPortions ?? 0,
      hasGift: gifts.length > 0,
      allGiftsOffBooks: gifts.length > 0 && gifts.every((gift) => gift.offBooks),
      notFundraisingReason: group.notFundraisingReason,
       codingMismatch: hasReconciliationCodingMismatch(allocationCoding, qboCoding),
    };
     const derived = deriveReconciliationMatchStatus(totals);
     if (group.needsReview) derived.flags.push("needs_review");
     return { ...group, derived };
  });
}

function groupSummary(group: MatchGroup) {
  return {
    id: group.id,
    implicit: !group.explicit,
    note: group.note,
    notFundraisingReason: group.notFundraisingReason,
    needsReview: group.needsReview,
    status: group.derived.status,
    flags: group.derived.flags,
    expectedBankTotal: group.derived.expectedBankTotal,
    bankDifference: group.derived.bankDifference,
    quickbooksDifferenceToGross: group.derived.quickbooksDifferenceToGross,
    quickbooksDifferenceToNet: group.derived.quickbooksDifferenceToNet,
    members: group.members,
  };
}

router.get(
  "/reconciliation/match/status",
  asyncHandler(async (req, res) => {
    const groups = await loadGroups({
      from: typeof req.query.from === "string" ? req.query.from : null,
      to: typeof req.query.to === "string" ? req.query.to : null,
    });
    const totals = new Map<string, { count: number; bankTotal: number }>();
    for (const group of groups) {
      const current = totals.get(group.derived.status) ?? { count: 0, bankTotal: 0 };
      current.count += 1;
      current.bankTotal += group.members
        .filter((member) => member.sourceType === "bank_transaction")
        .reduce((sum, member) => sum + member.amount, 0);
      totals.set(group.derived.status, current);
    }
    res.json({ statuses: Object.fromEntries(totals), totalGroups: groups.length });
  }),
);

/**
 * These small writes are the sole group-membership boundary. They are
 * finance-only because group membership changes accounting relationships; the
 * database partial unique index remains the final at-most-one-active-group
 * invariant.
 */
router.post("/reconciliation/match/groups", asyncHandler(async (req, res) => {
  if (!requireFinance(req, res)) return;
  const note = req.body?.note === undefined ? null : stringBody(req.body.note);
  const notFundraisingReason = req.body?.notFundraisingReason === undefined
    ? null
    : stringBody(req.body.notFundraisingReason, 2_000);
  if ((req.body?.note !== undefined && note === null) || (req.body?.notFundraisingReason !== undefined && notFundraisingReason === null)) {
    res.status(400).json({ error: "validation_error" });
    return;
  }
  const id = `rmg_${nanoid()}`;
  await db.execute(sql`
    INSERT INTO reconciliation_groups (id, note, not_fundraising_reason, created_by_user_id, updated_by_user_id)
    VALUES (${id}, ${note}, ${notFundraisingReason}, ${getAppUser(req)?.id ?? null}, ${getAppUser(req)?.id ?? null})
  `);
  res.status(201).json({ id, note, notFundraisingReason });
}));

router.post("/reconciliation/match/groups/:id/members", asyncHandler(async (req, res) => {
  if (!requireFinance(req, res)) return;
  const groupId = String(req.params.id);
  const sourceType = sourceTypeBody(req.body?.sourceType);
  const sourceId = stringBody(req.body?.sourceId, 500);
  if (!sourceType || !sourceId) {
    res.status(400).json({ error: "validation_error" });
    return;
  }
  if (!await groupExists(groupId)) {
    res.status(404).json({ error: "Reconciliation match group not found." });
    return;
  }
  try {
    const id = `rmgm_${nanoid()}`;
    await db.execute(sql`
      INSERT INTO reconciliation_group_members (id, group_id, source_type, source_id, created_by_user_id)
      VALUES (${id}, ${groupId}, ${sourceType}::reconciliation_group_member_source_type, ${sourceId}, ${getAppUser(req)?.id ?? null})
    `);
    res.status(201).json({ id, groupId, sourceType, sourceId });
  } catch (error) {
    const code = (error as { code?: string; cause?: { code?: string } }).code
      ?? (error as { cause?: { code?: string } }).cause?.code;
    if (code === "23505") {
      res.status(409).json({ error: "source_already_grouped" });
      return;
    }
    throw error;
  }
}));

router.delete("/reconciliation/match/groups/:id/members/:memberId", asyncHandler(async (req, res) => {
  if (!requireFinance(req, res)) return;
  const result = await db.execute(sql`
    UPDATE reconciliation_group_members
    SET archived_at = now()
    WHERE id = ${String(req.params.memberId)}
      AND group_id = ${String(req.params.id)}
      AND archived_at IS NULL
    RETURNING id
  `);
  if (result.rows.length === 0) {
    res.status(404).json({ error: "Reconciliation match member not found." });
    return;
  }
  res.status(204).send();
}));

router.post("/reconciliation/match/groups/:id/qbo-todo", asyncHandler(async (req, res) => {
  if (!requireFinance(req, res)) return;
  const groupId = String(req.params.id);
  const kind = req.body?.kind;
  if ((kind !== "enter" && kind !== "correct") || !await groupExists(groupId)) {
    res.status(kind !== "enter" && kind !== "correct" ? 400 : 404).json({
      error: kind !== "enter" && kind !== "correct" ? "validation_error" : "Reconciliation match group not found.",
    });
    return;
  }
  const instructions = req.body?.instructions && typeof req.body.instructions === "object" && !Array.isArray(req.body.instructions)
    ? req.body.instructions
    : {};
  const id = `qbt_${nanoid()}`;
  await db.execute(sql`
    INSERT INTO qbo_todo_items (id, group_id, kind, instructions, created_by_user_id)
    VALUES (${id}, ${groupId}, ${kind}::qbo_todo_item_kind, ${JSON.stringify(instructions)}::jsonb, ${getAppUser(req)?.id ?? null})
  `);
  res.status(201).json({ id, groupId, kind, instructions });
}));

router.post("/reconciliation/match/qbo-todo/:id/dismiss", asyncHandler(async (req, res) => {
  if (!requireFinance(req, res)) return;
  const dismissReason = req.body?.dismissReason === undefined ? null : stringBody(req.body.dismissReason, 2_000);
  if (req.body?.dismissReason !== undefined && dismissReason === null) {
    res.status(400).json({ error: "validation_error" });
    return;
  }
  const result = await db.execute(sql`
    UPDATE qbo_todo_items
    SET dismissed_at = now(), dismissed_by_user_id = ${getAppUser(req)?.id ?? null}, dismiss_reason = ${dismissReason}
    WHERE id = ${String(req.params.id)} AND dismissed_at IS NULL
    RETURNING id
  `);
  if (result.rows.length === 0) {
    res.status(404).json({ error: "QBO to-do item not found." });
    return;
  }
  res.status(204).send();
}));

router.get(
  "/reconciliation/match/gaps",
  asyncHandler(async (req, res) => {
    const status = typeof req.query.status === "string" ? req.query.status : null;
    const q = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "";
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
    const page = Math.max(1, Number(req.query.page) || 1);
    const groups = (await loadGroups({
      from: typeof req.query.from === "string" ? req.query.from : null,
      to: typeof req.query.to === "string" ? req.query.to : null,
    })).filter((group) => {
       if (
         status &&
         group.derived.status !== status &&
         !group.derived.flags.includes(
           status as "not_booked" | "coding_mismatch" | "needs_review",
         )
       ) return false;
      return !q || group.members.some((member) => `${member.label ?? ""} ${member.sourceId}`.toLowerCase().includes(q));
    });
    const start = (page - 1) * limit;
    res.json({ items: groups.slice(start, start + limit).map(groupSummary), total: groups.length, page, limit });
  }),
);

async function groupDetails(group: MatchGroup) {
  const memberIds = (type: MemberSource) => group.members
    .filter((member) => member.sourceType === type)
    .map((member) => member.sourceId);
  const [adjustments, reviews, todos, payouts, charges, qboRecords, gifts] = await Promise.all([
    group.explicit
      ? db.execute(sql`SELECT id, gift_id, kind::text, amount::text, source::text, note, created_at::text
          FROM reconciliation_group_adjustments WHERE group_id = ${group.id} AND archived_at IS NULL ORDER BY created_at`)
      : Promise.resolve({ rows: [] }),
    group.explicit
      ? db.execute(sql`SELECT id, kind, details, created_at::text
          FROM reconciliation_group_conversion_reviews
          WHERE group_id = ${group.id}
          ORDER BY created_at`)
      : Promise.resolve({ rows: [] }),
    group.explicit
      ? db.execute(sql`SELECT id, kind::text, instructions, created_at::text
          FROM qbo_todo_items WHERE group_id = ${group.id} AND dismissed_at IS NULL ORDER BY created_at`)
      : Promise.resolve({ rows: [] }),
    db.execute(sql`SELECT p.*, COALESCE((
        SELECT json_agg(c ORDER BY c.date_received, c.id)
        FROM stripe_staged_charges c WHERE c.stripe_payout_id = p.id
      ), '[]'::json) AS charges
      FROM stripe_payouts p WHERE p.id = ANY(${textArray(memberIds("stripe_payout"))})`),
    db.execute(sql`SELECT id, amount::text AS amount, date_received::text AS date_received,
        payer_name, line_description, raw_reference, qb_entity_type::text AS qb_entity_type,
        qb_deposit_id, entity_id, COALESCE(object_code_override, object_code) AS object_code,
        COALESCE(revenue_location_override, revenue_location) AS revenue_location,
        COALESCE(revenue_class_override, revenue_class) AS revenue_class,
        line_account_names, line_classes
      FROM staged_payments WHERE id = ANY(${textArray(memberIds("qbo_record"))})`),
    db.execute(sql`SELECT c.* FROM stripe_staged_charges c
      WHERE c.id = ANY(${textArray(memberIds("stripe_charge"))})`),
    db.execute(sql`SELECT g.id, g.name, g.amount::text AS amount, g.date_received::text AS date_received,
        g.organization_id, g.individual_giver_person_id, g.household_id,
        COALESCE(o.name, concat_ws(' ', pe.first_name, pe.last_name), h.name) AS donor_name,
        COALESCE((
          SELECT json_agg(ga ORDER BY ga.id) FROM gift_allocations ga WHERE ga.gift_id = g.id
        ), '[]'::json) AS allocations
      FROM gifts_and_payments g
      LEFT JOIN organizations o ON o.id = g.organization_id
      LEFT JOIN people pe ON pe.id = g.individual_giver_person_id
      LEFT JOIN households h ON h.id = g.household_id
      WHERE g.id = ANY(${textArray(memberIds("gift"))})`),
  ]);
  return {
    ...groupSummary(group),
    sourceFacts: {
      stripePayouts: payouts.rows,
      stripeCharges: charges.rows,
      quickbooksRecords: qboRecords.rows,
      gifts: gifts.rows,
    },
    adjustments: adjustments.rows,
    reviewItems: reviews.rows,
    openTodoItems: todos.rows,
  };
}

async function sendGroup(id: string, res: Response) {
  const group = (await loadGroups()).find((candidate) => candidate.id === id);
  if (!group) {
    res.status(404).json({ error: "Reconciliation match group not found." });
    return;
  }
  res.json(await groupDetails(group));
}

router.get("/reconciliation/match/groups/:id", asyncHandler(async (req, res) => {
  await sendGroup(String(req.params.id), res);
}));

router.get("/reconciliation/match/lookup/:sourceType/:sourceId", asyncHandler(async (req, res) => {
  const sourceType = req.params.sourceType as MemberSource;
  if (!sourceTypes.has(sourceType)) {
    res.status(400).json({ error: "Invalid reconciliation source type." });
    return;
  }
  const group = (await loadGroups()).find((candidate) =>
    candidate.members.some((member) => member.sourceType === sourceType && member.sourceId === String(req.params.sourceId)),
  );
  if (!group) {
    res.status(404).json({ error: "Reconciliation source record not found." });
    return;
  }
  res.json(await groupDetails(group));
}));

router.get("/reconciliation/match/qbo-todo", asyncHandler(async (_req, res) => {
  const [groups, todos] = await Promise.all([
    loadGroups(),
    db.execute<{ id: string; group_id: string; kind: string; instructions: Record<string, unknown>; created_at: string }>(sql`
      SELECT id, group_id, kind::text, instructions, created_at::text
      FROM qbo_todo_items
      WHERE dismissed_at IS NULL
      ORDER BY created_at ASC
    `),
  ]);
  const byId = new Map(groups.map((group) => [group.id, group]));
  res.json({
    items: todos.rows
      .filter((todo) => {
        const group = byId.get(todo.group_id);
        return group ? isQboTodoOpen(group.derived) : false;
      })
      .map((todo) => ({ ...todo, group: groupSummary(byId.get(todo.group_id)!) })),
  });
}));

export default router;
