import { Router, type IRouter, type Response } from "express";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { asyncHandler } from "../../lib/helpers";
import {
  deriveReconciliationMatchStatus,
  isQboTodoOpen,
  type ReconciliationMatchTotals,
} from "../../lib/reconciliationMatchStatus";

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
};

type MatchGroup = {
  id: string;
  explicit: boolean;
  note: string | null;
  notFundraisingReason: string | null;
  members: Array<{
    sourceType: MemberSource;
    sourceId: string;
    amount: number;
    occurredOn: string | null;
    label: string | null;
    offBooks: boolean;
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

function numberOf(value: string | null): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * The first read-side implementation intentionally builds a single normalized
 * evidence universe before deriving statuses. Explicit groups collapse their
 * members; an unclaimed row becomes a stable implicit one-member group.
 *
 * Stripe charge fees are represented through their charge net in the expected
 * bank side. Portal/manual adjustments are read from group adjustments below.
 */
async function loadGroups(): Promise<MatchGroup[]> {
  const result = await db.execute<MatchRow>(sql`
    WITH source_rows AS (
      SELECT 'bank_transaction'::reconciliation_group_member_source_type AS source_type,
             bt.id AS source_id, bt.deposit::text AS amount, bt.txn_date::text AS occurred_on,
             COALESCE(bt.payee, bt.memo, bt.ref_no) AS label, false AS off_books
      FROM bank_transactions bt
      WHERE bt.source = 'bank_csv_export' AND bt.deposit > 0
      UNION ALL
      SELECT 'qbo_record'::reconciliation_group_member_source_type, sp.id,
             sp.amount::text, sp.date_received::text,
             COALESCE(sp.payer_name, sp.line_description, sp.raw_reference), false
      FROM staged_payments sp
      WHERE sp.split_parent_id IS NULL
      UNION ALL
      SELECT 'stripe_payout'::reconciliation_group_member_source_type, sp.id,
             sp.amount::text, sp.arrival_date::text, sp.id, false
      FROM stripe_payouts sp
      UNION ALL
      SELECT 'stripe_charge'::reconciliation_group_member_source_type, sc.id,
             sc.gross_amount::text, sc.date_received::text,
             COALESCE(sc.payer_name, sc.description), false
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
             ) AS off_books
      FROM gifts_and_payments g
      WHERE g.archived_at IS NULL AND g.loan_or_grant = 'grant'
    )
    SELECT rgm.group_id, rg.note AS group_note, rg.not_fundraising_reason,
           sr.source_type, sr.source_id, sr.amount, sr.occurred_on, sr.label, sr.off_books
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
      members: [],
    };
    group.members.push({
      sourceType: row.source_type,
      sourceId: row.source_id,
      amount: numberOf(row.amount),
      occurredOn: row.occurred_on,
      label: row.label,
      offBooks: row.off_books,
    });
    groups.set(id, group);
  }

  const adjustmentRows = await db.execute<{ group_id: string; amount: string }>(sql`
    SELECT group_id, amount::text
    FROM reconciliation_group_adjustments
    WHERE archived_at IS NULL
  `);
  const adjustments = new Map<string, number>();
  for (const row of adjustmentRows.rows) {
    adjustments.set(row.group_id, (adjustments.get(row.group_id) ?? 0) + numberOf(row.amount));
  }

  return [...groups.values()].map((group) => {
    const gifts = group.members.filter((member) => member.sourceType === "gift");
    const totals: ReconciliationMatchTotals = {
      bankTotal: group.members
        .filter((member) => member.sourceType === "bank_transaction")
        .reduce((sum, member) => sum + member.amount, 0),
      quickbooksTotal: group.members
        .filter((member) => member.sourceType === "qbo_record")
        .reduce((sum, member) => sum + member.amount, 0),
      giftTotal: gifts.reduce((sum, member) => sum + member.amount, 0),
      feeAdjustments: adjustments.get(group.id) ?? 0,
      hasGift: gifts.length > 0,
      allGiftsOffBooks: gifts.length > 0 && gifts.every((gift) => gift.offBooks),
      notFundraisingReason: group.notFundraisingReason,
    };
    return { ...group, derived: deriveReconciliationMatchStatus(totals) };
  });
}

function groupSummary(group: MatchGroup) {
  return {
    id: group.id,
    implicit: !group.explicit,
    note: group.note,
    notFundraisingReason: group.notFundraisingReason,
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
  asyncHandler(async (_req, res) => {
    const groups = await loadGroups();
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

router.get(
  "/reconciliation/match/gaps",
  asyncHandler(async (req, res) => {
    const status = typeof req.query.status === "string" ? req.query.status : null;
    const q = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "";
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
    const page = Math.max(1, Number(req.query.page) || 1);
    const groups = (await loadGroups()).filter((group) => {
      if (status && group.derived.status !== status && !group.derived.flags.includes(status as "not_booked" | "coding_mismatch")) return false;
      return !q || group.members.some((member) => `${member.label ?? ""} ${member.sourceId}`.toLowerCase().includes(q));
    });
    const start = (page - 1) * limit;
    res.json({ items: groups.slice(start, start + limit).map(groupSummary), total: groups.length, page, limit });
  }),
);

async function sendGroup(id: string, res: Response) {
  const group = (await loadGroups()).find((candidate) => candidate.id === id);
  if (!group) {
    res.status(404).json({ error: "Reconciliation match group not found." });
    return;
  }
  res.json(groupSummary(group));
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
  res.json(groupSummary(group));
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
