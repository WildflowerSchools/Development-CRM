import { db } from "@workspace/db";
import { sql, type SQL } from "drizzle-orm";
import {
  deriveReconciliationMatchStatus,
  hasReconciliationCodingMismatch,
  type DerivedReconciliationMatchStatus,
  type ReconciliationMatchTotals,
} from "./reconciliationMatchStatus";
import { giftAllocationCodingPreview } from "./revenueCoding";
import { maskDonorNameByIdsSql, type Viewer } from "./identityVisibility";

/**
 * Shared read model for reconciliation match groups. The REST routes and the
 * CRM connector's reconciliation tools both read through here so the app
 * report and Claude always agree on totals and derived status.
 */
export type MemberSource = "bank_transaction" | "qbo_record" | "stripe_payout" | "stripe_charge" | "gift";

export const MEMBER_SOURCES: readonly MemberSource[] = [
  "bank_transaction",
  "qbo_record",
  "stripe_payout",
  "stripe_charge",
  "gift",
];
export const memberSourceSet = new Set<MemberSource>(MEMBER_SOURCES);

export type MatchMember = {
  sourceType: MemberSource;
  sourceId: string;
  amount: number;
  occurredOn: string | null;
  label: string | null;
  offBooks: boolean;
  /** Stripe fee (charges/payouts) or Donorbox processing fee (gifts). */
  feeAmount: number;
  refundAmount: number;
  coding: {
    entityId: string | null;
    objectCode: string | null;
    revenueLocation: string | null;
    revenueClass: string | null;
  };
};

export type GroupAdjustmentTotals = { fees: number; explainedBankPortions: number };

export type MatchGroup = {
  id: string;
  explicit: boolean;
  note: string | null;
  notFundraisingReason: string | null;
  needsReview: boolean;
  members: MatchMember[];
  adjustments: GroupAdjustmentTotals;
  totals: ReconciliationMatchTotals;
  derived: DerivedReconciliationMatchStatus;
};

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

export function numberOf(value: string | number | null | undefined): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function textArray(values: string[]) {
  return values.length === 0
    ? sql`ARRAY[]::text[]`
    : sql`ARRAY[${sql.join(values.map((value) => sql`${value}`), sql`, `)}]::text[]`;
}

export function implicitGroupId(sourceType: MemberSource, sourceId: string) {
  return `implicit:${sourceType}:${sourceId}`;
}

export function parseImplicitGroupId(id: string): { sourceType: MemberSource; sourceId: string } | null {
  const match = /^implicit:([a-z_]+):(.+)$/.exec(id);
  if (!match || !memberSourceSet.has(match[1] as MemberSource)) return null;
  return { sourceType: match[1] as MemberSource, sourceId: match[2] };
}

const sum = (members: MatchMember[], type: MemberSource) =>
  members.filter((member) => member.sourceType === type).reduce((total, member) => total + member.amount, 0);

/**
 * Pure totals for one set of members. Used for the stored groups and for
 * previews of proposed fixes, so a preview's "after" status is computed with
 * exactly the rules the report uses.
 *
 * Stripe fees and refunds come from payouts when the group has any (a payout
 * already nets its charges), otherwise from its charges. Donorbox processing
 * fees ride on gift members. Portal/DAF/manual fees and non-fundraising
 * portions come from group adjustments.
 */
export function computeGroupTotals(
  members: MatchMember[],
  adjustments: GroupAdjustmentTotals,
  notFundraisingReason: string | null,
  codingMismatch = false,
): ReconciliationMatchTotals {
  const gifts = members.filter((member) => member.sourceType === "gift");
  const payouts = members.filter((member) => member.sourceType === "stripe_payout");
  const stripeFeesAndRefunds = (payouts.length > 0
    ? payouts
    : members.filter((member) => member.sourceType === "stripe_charge"))
    .reduce((total, member) => total + member.feeAmount + member.refundAmount, 0);
  const donorboxFees = gifts.reduce((total, gift) => total + gift.feeAmount, 0);
  return {
    bankTotal: sum(members, "bank_transaction"),
    quickbooksTotal: sum(members, "qbo_record"),
    giftTotal: sum(members, "gift"),
    feeAdjustments: stripeFeesAndRefunds + donorboxFees + adjustments.fees,
    explainedBankPortions: adjustments.explainedBankPortions,
    hasGift: gifts.length > 0,
    allGiftsOffBooks: gifts.length > 0 && gifts.every((gift) => gift.offBooks),
    notFundraisingReason,
    codingMismatch,
  };
}

export function deriveGroup(
  members: MatchMember[],
  adjustments: GroupAdjustmentTotals,
  notFundraisingReason: string | null,
  needsReview: boolean,
  codingMismatch = false,
) {
  const totals = computeGroupTotals(members, adjustments, notFundraisingReason, codingMismatch);
  const derived = deriveReconciliationMatchStatus(totals);
  if (needsReview) derived.flags.push("needs_review");
  return { totals, derived };
}

export type LoadGroupsOptions = {
  from?: string | null;
  to?: string | null;
  /** Masks donor names on gift labels for anonymous donors the viewer can't see. */
  viewer?: Viewer;
};

function giftLabel(viewer?: Viewer): SQL {
  return viewer
    ? maskDonorNameByIdsSql(sql`g.name`, sql`g.organization_id`, sql`g.individual_giver_person_id`, viewer)
    : sql`g.name`;
}

/**
 * Builds one normalized evidence universe before deriving statuses. Explicit
 * groups collapse their members; an unclaimed row becomes a stable implicit
 * one-member group.
 */
export async function loadGroups(options: LoadGroupsOptions = {}): Promise<MatchGroup[]> {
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
             g.amount::text, g.date_received::text, ${giftLabel(options.viewer)},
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

  const donorboxFeeRows = await db.execute<{ gift_id: string; amount: string }>(sql`
    SELECT pu.gift_id, COALESCE(SUM(dd.processing_fee), 0)::text AS amount
    FROM payment_units pu
    JOIN donorbox_donations dd ON dd.id = pu.donorbox_donation_id
    WHERE pu.gift_id IS NOT NULL
      AND pu.stripe_charge_id IS NULL
      AND pu.source_staged_payment_id IS NULL
      AND dd.donation_type IS DISTINCT FROM 'stripe'
    GROUP BY pu.gift_id
  `);
  const donorboxFees = new Map(donorboxFeeRows.rows.map((row) => [row.gift_id, numberOf(row.amount)]));

  type Draft = Omit<MatchGroup, "totals" | "derived" | "adjustments">;
  const groups = new Map<string, Draft>();
  for (const row of result.rows) {
    const explicit = !!row.group_id;
    const id = row.group_id ?? implicitGroupId(row.source_type, row.source_id);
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
      // Donorbox fees apply to a Donorbox unit with no Stripe charge and no
      // QuickBooks record; they ride on the gift so previews keep them.
      feeAmount: row.source_type === "gift"
        ? donorboxFees.get(row.source_id) ?? 0
        : numberOf(row.fee_amount),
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
  const adjustments = new Map<string, GroupAdjustmentTotals>();
  for (const row of adjustmentRows.rows) {
    const totals = adjustments.get(row.group_id) ?? { fees: 0, explainedBankPortions: 0 };
    if (row.kind === "not_fundraising_portion") totals.explainedBankPortions += numberOf(row.amount);
    else totals.fees += numberOf(row.amount);
    adjustments.set(row.group_id, totals);
  }

  const reviewRows = await db.execute<{ group_id: string }>(sql`
    SELECT group_id
    FROM reconciliation_group_conversion_reviews
    WHERE kind = 'needs_review_exclusion_with_gift' AND resolved_at IS NULL
  `);
  const groupsNeedingReview = new Set(reviewRows.rows.map((row) => row.group_id));

  // Coding can only disagree where a group holds both a gift and a QuickBooks
  // record, so only those gifts pay for the allocation coding preview.
  const codingGiftIds = [...new Set([...groups.values()]
    .filter((group) => group.members.some((m) => m.sourceType === "qbo_record"))
    .flatMap((group) => group.members.filter((m) => m.sourceType === "gift").map((m) => m.sourceId)))];
  const allocationsByGift = new Map<string, Array<{
    entityId: string | null;
    coding: Awaited<ReturnType<typeof giftAllocationCodingPreview>>;
  }>>();
  if (codingGiftIds.length > 0) {
    const allocationRows = await db.execute<{ id: string; gift_id: string; entity_id: string | null }>(sql`
      SELECT id, gift_id, entity_id FROM gift_allocations WHERE gift_id = ANY(${textArray(codingGiftIds)})
    `);
    for (const allocation of allocationRows.rows) {
      const list = allocationsByGift.get(allocation.gift_id) ?? [];
      list.push({ entityId: allocation.entity_id, coding: await giftAllocationCodingPreview(allocation.id) });
      allocationsByGift.set(allocation.gift_id, list);
    }
  }

  return [...groups.values()]
    .filter((group) => {
      const dates = group.members.map((member) => member.occurredOn).filter((date): date is string => !!date);
      return (!options.from || dates.some((date) => date >= options.from!))
        && (!options.to || dates.some((date) => date <= options.to!));
    })
    .map((group) => {
      const allocationCoding = group.members
        .filter((member) => member.sourceType === "gift")
        .flatMap((gift) => (allocationsByGift.get(gift.sourceId) ?? []).filter((allocation) => !!allocation.coding))
        .map((allocation) => ({
          entityId: allocation.entityId,
          objectCode: allocation.coding!.objectCode,
          revenueLocation: allocation.coding!.location,
          revenueClass: allocation.coding!.revenueClass,
        }));
      const qboCoding = group.members
        .filter((member) => member.sourceType === "qbo_record")
        .map((member) => member.coding);
      const needsReview = groupsNeedingReview.has(group.id);
      const groupAdjustments = adjustments.get(group.id) ?? { fees: 0, explainedBankPortions: 0 };
      const { totals, derived } = deriveGroup(
        group.members,
        groupAdjustments,
        group.notFundraisingReason,
        needsReview,
        hasReconciliationCodingMismatch(allocationCoding, qboCoding),
      );
      return { ...group, needsReview, adjustments: groupAdjustments, totals, derived };
    });
}

export function groupSummary(group: MatchGroup) {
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

export async function groupDetails(group: MatchGroup, viewer?: Viewer) {
  const memberIds = (type: MemberSource) => group.members
    .filter((member) => member.sourceType === type)
    .map((member) => member.sourceId);
  const donorName = viewer
    ? maskDonorNameByIdsSql(
      sql`COALESCE(o.name, concat_ws(' ', pe.first_name, pe.last_name), h.name)`,
      sql`g.organization_id`, sql`g.individual_giver_person_id`, viewer)
    : sql`COALESCE(o.name, concat_ws(' ', pe.first_name, pe.last_name), h.name)`;
  const giftName = viewer
    ? maskDonorNameByIdsSql(sql`g.name`, sql`g.organization_id`, sql`g.individual_giver_person_id`, viewer)
    : sql`g.name`;
  const [adjustments, reviews, todos, payouts, charges, qboRecords, gifts] = await Promise.all([
    group.explicit
      ? db.execute(sql`SELECT id, gift_id, kind::text, amount::text, source::text, note, created_at::text
          FROM reconciliation_group_adjustments WHERE group_id = ${group.id} AND archived_at IS NULL ORDER BY created_at`)
      : Promise.resolve({ rows: [] }),
    group.explicit
      ? db.execute(sql`SELECT id, kind, details, created_at::text, resolved_at::text, resolution_note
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
    db.execute(sql`SELECT g.id, ${giftName} AS name, g.amount::text AS amount, g.date_received::text AS date_received,
        g.organization_id, g.individual_giver_person_id, g.household_id,
        ${donorName} AS donor_name,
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
    totals: group.totals,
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
