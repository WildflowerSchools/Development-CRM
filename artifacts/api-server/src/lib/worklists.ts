import {
  opportunitiesAndPledges,
  giftsAndPayments,
  giftAllocations,
  pledgeAllocations,
  stagedPayments,
  stripeStagedCharges,
} from "@workspace/db/schema";
import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { stagedStatusWhere, chargeStatusWhere } from "./derivedStatus";

// ───────────────────────────────────────────────────────────────────────────
// Donor-lifecycle worklists ("what hasn't been done yet").
//
// These predicate builders are the SINGLE source of truth for each worklist so
// the filtered-list routes (opportunities / gifts) and the dashboard worklist
// counts can never drift apart. Each returns an array of drizzle SQL predicates
// to be AND-ed into a WHERE clause.
//
// Correlated-subquery note: interpolating a real table column (e.g.
// `opportunitiesAndPledges.id`) into a sql`` template renders it qualified by
// the actual table name, so the references below bind to the OUTER row even
// inside a sub-SELECT over another table. (This mirrors the existing
// paidPresence subquery in the opportunities route.)
// ───────────────────────────────────────────────────────────────────────────

export const OPP_WORKLISTS = [
  "no_formal_agreement",
  "commitment_verbal",
  "commitment_informal_written",
  "commitment_formal_agreement",
  "committed_unpaid",
  "partially_paid",
  "overdue_fixed_close",
] as const;
export type OppWorklist = (typeof OPP_WORKLISTS)[number];

export const GIFT_WORKLISTS = ["missing_allocations"] as const;
export type GiftWorklist = (typeof GIFT_WORKLISTS)[number];

// SUM of non-archived recorded payments against an opportunity.
const oppPaidSum = sql`(SELECT COALESCE(SUM(gp.amount), 0) FROM gifts_and_payments gp WHERE gp.opportunity_id = ${opportunitiesAndPledges.id} AND gp.archived_at IS NULL)`;

/**
 * Predicates for an opportunity/pledge worklist. Does NOT include the
 * archived-row filter — callers apply their own (the list route honors the
 * admin "show archived" toggle; the dashboard always excludes archived).
 */
export function oppWorklistConds(worklist: OppWorklist): SQL[] {
  switch (worklist) {
    case "no_formal_agreement":
      // A recorded commitment, still open or an unpaid/partly paid pledge,
      // backed only by a verbal or informal written yes: no signed agreement
      // or grant letter on file yet.
      return [
        inArray(opportunitiesAndPledges.commitmentEvidenceLevel, ["verbal", "informal_written"]),
        inArray(opportunitiesAndPledges.status, ["open", "pledge"]),
      ];
    case "commitment_verbal":
    case "commitment_informal_written":
    case "commitment_formal_agreement":
      // Every live commitment at that evidence level (paid ones included:
      // the evidence still matters for the audit). Lost and dormant left out.
      return [
        eq(
          opportunitiesAndPledges.commitmentEvidenceLevel,
          worklist.slice("commitment_".length) as "verbal" | "informal_written" | "formal_agreement",
        ),
        sql`${opportunitiesAndPledges.status} NOT IN ('lost', 'dormant')`,
      ];
    case "committed_unpaid":
      // A written pledge nothing has been paid against yet.
      return [eq(opportunitiesAndPledges.status, "pledge"), sql`${oppPaidSum} <= 0`];
    case "partially_paid":
      // A pledge with some money in but not fully paid. A fully-paid pledge
      // flips to status=cash_in, so status=pledge + paid>0 ⇒ paid < awarded.
      return [eq(opportunitiesAndPledges.status, "pledge"), sql`${oppPaidSum} > 0`];
    case "overdue_fixed_close":
      // Deliberately use the fixed date column only. A rolling months-out
      // estimate is not a projected close date and must never enter this
      // overdue worklist.
      return [
        eq(opportunitiesAndPledges.status, "open"),
        isNull(opportunitiesAndPledges.projectedCloseMonthsOut),
        sql`${opportunitiesAndPledges.projectedCloseDate} < CURRENT_DATE - INTERVAL '1 year'`,
      ];
  }
}

/** Predicates for a gift worklist. (Archived filter applied by the caller.) */
export function giftWorklistConds(worklist: GiftWorklist): SQL[] {
  switch (worklist) {
    case "missing_allocations":
      // ALL money scope lives on allocation rows, so a gift with none is
      // uncoded/unattributed and needs allocation work.
      return [
        sql`NOT EXISTS (SELECT 1 FROM ${giftAllocations} WHERE ${giftAllocations.giftId} = ${giftsAndPayments.id})`,
      ];
  }
}

// ─── Entity scoping (mirrors the global entity filter on each list route) ────

/** Opportunity is in-scope when it has an allocation pinned to one of `entityIds`. */
export function oppEntityScope(entityIds: string[]): SQL | undefined {
  if (entityIds.length === 0) return undefined;
  return sql`EXISTS (SELECT 1 FROM ${pledgeAllocations} WHERE ${pledgeAllocations.pledgeOrOpportunityId} = ${opportunitiesAndPledges.id} AND ${inArray(pledgeAllocations.entityId, entityIds)})`;
}

/** Gift is in-scope when it has an allocation pinned to one of `entityIds`. */
export function giftEntityScope(entityIds: string[]): SQL | undefined {
  if (entityIds.length === 0) return undefined;
  return sql`EXISTS (SELECT 1 FROM ${giftAllocations} WHERE ${giftAllocations.giftId} = ${giftsAndPayments.id} AND ${inArray(giftAllocations.entityId, entityIds)})`;
}

// ─── Dashboard count predicates (always exclude archived) ───────────────────

/** Full WHERE for a dashboard opportunity worklist count (entity-scoped). */
export function oppWorklistCountWhere(worklist: OppWorklist, entityIds: string[]): SQL {
  const parts: SQL[] = [
    ...oppWorklistConds(worklist),
    isNull(opportunitiesAndPledges.archivedAt),
  ];
  const scope = oppEntityScope(entityIds);
  if (scope) parts.push(scope);
  return and(...parts)!;
}

/** Full WHERE for the dashboard gifts-missing-allocations count (entity-scoped). */
export function giftWorklistCountWhere(worklist: GiftWorklist, entityIds: string[]): SQL {
  const parts: SQL[] = [...giftWorklistConds(worklist), isNull(giftsAndPayments.archivedAt)];
  const scope = giftEntityScope(entityIds);
  if (scope) parts.push(scope);
  return and(...parts)!;
}

/**
 * WHERE for the staged-money worklist count on a given staged table. "Not yet
 * processed" = DERIVED status still 'pending' (lib/derivedStatus.ts — no stored
 * status column exists). `staged_payments` is entity-scoped via its `entity_id`
 * column; `stripe_staged_charges` has no entity column, so pass
 * `entityScoped: false` for it.
 */
export function stagedPendingWhere(
  table: typeof stagedPayments | typeof stripeStagedCharges,
  entityIds: string[],
  entityScoped: boolean,
): SQL {
  const parts: SQL[] = [
    table === stagedPayments
      ? stagedStatusWhere.pending
      : chargeStatusWhere.pending,
  ];
  if (entityScoped && entityIds.length > 0) {
    parts.push(inArray((table as typeof stagedPayments).entityId, entityIds));
  }
  return and(...parts)!;
}
