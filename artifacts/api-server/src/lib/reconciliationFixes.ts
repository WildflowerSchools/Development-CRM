import { createHash } from "node:crypto";
import type { Request } from "express";
import { z } from "zod";
import { sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@workspace/db";
import { ActivityMutationError } from "./activityMutations";
import { assertNewExpenseAmount } from "./newExpenseAmount";
import { recordAudit } from "./audit";
import {
  deriveGroup,
  loadGroups,
  memberSourceSet,
  parseImplicitGroupId,
  textArray,
  numberOf,
  type GroupAdjustmentTotals,
  type MatchGroup,
  type MatchMember,
  type MemberSource,
} from "./reconciliationMatchGroups";
import type { Viewer } from "./identityVisibility";
import { giftAllocations, giftsAndPayments, intendedUsageEnum, restrictionAxisEnum } from "@workspace/db/schema";
import { newId } from "./helpers";
import { resolveGiftFreeze } from "./freezeGuard";
import { assertGiftHasAllocations } from "./giftAllocationSeed";
import {
  ReconcileAbort,
  applyOpportunityPaymentTransition,
  copyPledgeAllocationsToGift,
  lockAndValidateOpportunityForReceivedPayment,
} from "./reconciliationCommit";
import { applyDerivedOppFieldsMany } from "./pledgeStage";
import { enqueueDonorSignal } from "./taskSuggestionQueue";

/**
 * Propose / apply / undo for reconciliation match groups, used by the CRM
 * connector. A proposal is stateless: the preview returns a fingerprint of
 * everything it read, and apply refuses if any of it changed since.
 */
type Executor = Pick<typeof db, "execute">;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const sourceType = z.enum(["bank_transaction", "qbo_record", "stripe_payout", "stripe_charge", "gift"]);
const id = z.string().trim().min(1).max(300);
/** An existing group id, an implicit single-record group id, or new:<ref> from create_group. */
const groupRef = z.string().trim().min(1).max(400);
const money = z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/, "Use a positive decimal amount like 125.00");
const note = z.string().trim().min(1).max(2_000);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

/** Records that are money in the CRM: a gift may only be created against one of these. */
export const MONEY_SOURCES: ReadonlySet<MemberSource> = new Set(["bank_transaction", "stripe_payout", "stripe_charge"]);

const giftAllocation = z.object({
  amount: money,
  newExpenseAmount: money.optional(),
  entityId: id.optional(),
  grantYear: id.optional(),
  intendedUsage: z.enum(intendedUsageEnum.enumValues).optional(),
  fundableProjectId: id.optional(),
  regionalRestrictionType: z.enum(restrictionAxisEnum.enumValues).optional(),
  otherRestrictionType: z.enum(restrictionAxisEnum.enumValues).optional(),
  timeRestrictionType: z.enum(restrictionAxisEnum.enumValues).optional(),
  countsTowardGoal: z.boolean().optional(),
  purposeVerbatim: z.string().trim().min(1).max(2_000).optional(),
}).strict();
export type GiftAllocationInput = z.infer<typeof giftAllocation>;

export const fixAction = z.discriminatedUnion("type", [
  z.object({ type: z.literal("create_group"), ref: z.string().trim().regex(/^[A-Za-z0-9_-]{1,40}$/), note: note.optional() }).strict(),
  z.object({
    type: z.literal("add_member"), groupId: groupRef, sourceType, sourceId: id,
    moveFromCurrentGroup: z.boolean().default(false),
  }).strict(),
  z.object({ type: z.literal("remove_member"), sourceType, sourceId: id }).strict(),
  z.object({ type: z.literal("merge_groups"), fromGroupId: groupRef, intoGroupId: groupRef }).strict(),
  z.object({
    type: z.literal("add_adjustment"), groupId: groupRef,
    kind: z.enum(["processor_fee", "portal_fee", "not_fundraising_portion", "other"]),
    amount: money,
    source: z.enum(["benevity_report", "daf_statement", "donor_record", "manual"]),
    giftId: id.optional(), note: note.optional(),
  }).strict(),
  z.object({ type: z.literal("archive_adjustment"), adjustmentId: id }).strict(),
  z.object({ type: z.literal("set_not_fundraising"), groupId: groupRef, reason: note.nullable() }).strict(),
  z.object({ type: z.literal("set_group_note"), groupId: groupRef, note: note.nullable() }).strict(),
  z.object({ type: z.literal("resolve_review"), reviewId: id, note }).strict(),
  z.object({
    type: z.literal("create_gift"), groupId: groupRef,
    donor: z.object({ organizationId: id.optional(), personId: id.optional(), householdId: id.optional() }).strict(),
    amount: money,
    dateReceived: isoDate.optional(),
    name: z.string().trim().min(1).max(300).optional(),
    /** The opportunity or pledge this money pays. */
    opportunityId: id.optional(),
    /** One expected payment on that pledge this money is (checked to belong to it). */
    expectedPaymentId: id.optional(),
    /** Required for an open opportunity: did it become a one-time gift, or a pledge whose first payment this is? */
    opportunityTransition: z.enum(["gift", "pledge"]).optional(),
    /** Omit only with opportunityId, to copy the pledge's allocations scaled to this amount. */
    allocations: z.array(giftAllocation).min(1).max(20).optional(),
    note: note.optional(),
  }).strict(),
  z.object({
    type: z.literal("create_qbo_todo"), groupId: groupRef, kind: z.enum(["enter", "correct"]),
    instructions: z.object({
      date: z.string().max(40).optional(), amount: z.string().max(40).optional(), payer: z.string().max(300).optional(),
      memo: z.string().max(2_000).optional(), account: z.string().max(300).optional(), class: z.string().max(300).optional(),
      location: z.string().max(300).optional(), note: z.string().max(2_000).optional(),
    }).strict(),
  }).strict(),
]);
export type FixAction = z.infer<typeof fixAction>;
type CreateGiftAction = Extract<FixAction, { type: "create_gift" }>;

const cents = (value: number) => Math.round((value + Number.EPSILON) * 100);

/**
 * The money a group's gifts can account for, on the same net-of-fees basis the
 * status derivation compares: the bank credit when there is one, else the
 * Stripe payouts (already net), else the Stripe charges net of their fees and
 * refunds. Null when the group has no money record at all.
 */
export function groupMoneyNet(members: MatchMember[]): number | null {
  const of = (type: MemberSource) => members.filter((m) => m.sourceType === type);
  const sumAmount = (rows: MatchMember[]) => rows.reduce((t, m) => t + m.amount, 0);
  if (of("bank_transaction").length) return sumAmount(of("bank_transaction"));
  if (of("stripe_payout").length) return sumAmount(of("stripe_payout"));
  const charges = of("stripe_charge");
  if (charges.length) return charges.reduce((t, m) => t + m.amount - m.feeAmount - m.refundAmount, 0);
  return null;
}
export const fixActions = z.array(fixAction).min(1).max(50);

export type Principal = Viewer & { id: string; role: string };

/**
 * Who may do what (Matt, Dec 16): every connector user (admin, team member,
 * finance) may make any change inside the CRM, including links to QuickBooks
 * records and fee adjustments. Changing QuickBooks itself is Finance's own
 * step, taken from the QuickBooks to-do list (closing a to-do is finance-only).
 */
export function canManageAccounting(role: string) {
  return role === "finance" || role === "admin";
}

type StateGroup = {
  id: string;
  isNew: boolean;
  explicit: boolean;
  note: string | null;
  notFundraisingReason: string | null;
  needsReview: boolean;
  members: MatchMember[];
  adjustments: Array<{ id: string; kind: string; amount: number; archived: boolean; isNew: boolean }>;
  archived: boolean;
};

export type Effect = Record<string, unknown> & { type: string };

function adjustmentTotals(group: StateGroup): GroupAdjustmentTotals {
  return group.adjustments.filter((a) => !a.archived).reduce((total, a) => a.kind === "not_fundraising_portion"
    ? { ...total, explainedBankPortions: total.explainedBankPortions + a.amount }
    : { ...total, fees: total.fees + a.amount }, { fees: 0, explainedBankPortions: 0 });
}

function statusOf(group: StateGroup) {
  const { totals, derived } = deriveGroup(group.members, adjustmentTotals(group), group.notFundraisingReason, group.needsReview);
  return {
    status: derived.status, flags: derived.flags,
    bankTotal: totals.bankTotal, quickbooksTotal: totals.quickbooksTotal, giftTotal: totals.giftTotal,
    fees: totals.feeAdjustments, explainedBankPortions: totals.explainedBankPortions ?? 0,
    expectedBankTotal: derived.expectedBankTotal, bankDifference: derived.bankDifference,
  };
}

type Plan = {
  effects: Effect[];
  before: Record<string, ReturnType<typeof statusOf>>;
  after: Record<string, ReturnType<typeof statusOf> & { archived: boolean }>;
  warnings: string[];
  touched: { groupIds: string[]; sources: Array<[MemberSource, string]>; adjustmentIds: string[]; reviewIds: string[] };
};

type DonorColumns = { organizationId: string | null; individualGiverPersonId: string | null; householdId: string | null };

/**
 * Validates a create_gift's donor, opportunity, expected payment and
 * allocations against the database. Read-only; runs at preview and again at
 * apply. The opportunity's lifecycle rules are rechecked under lock at apply.
 */
async function checkCreateGift(action: CreateGiftAction, exec: Executor): Promise<{
  donor: DonorColumns; opportunityId: string | null; warning?: string;
}> {
  const given = [action.donor.organizationId, action.donor.personId, action.donor.householdId].filter(Boolean);
  if (given.length !== 1) throw new ActivityMutationError(400, "Give exactly one donor: organizationId, personId or householdId.");
  const donor: DonorColumns = {
    organizationId: action.donor.organizationId ?? null,
    individualGiverPersonId: action.donor.personId ?? null,
    householdId: action.donor.householdId ?? null,
  };
  const [donorRow] = (await exec.execute<{ ok: boolean }>(
    donor.organizationId ? sql`SELECT true AS ok FROM organizations WHERE id = ${donor.organizationId} AND archived_at IS NULL`
      : donor.individualGiverPersonId ? sql`SELECT true AS ok FROM people WHERE id = ${donor.individualGiverPersonId} AND archived_at IS NULL`
        : sql`SELECT true AS ok FROM households WHERE id = ${donor.householdId} AND archived_at IS NULL`)).rows;
  if (!donorRow) throw new ActivityMutationError(404, "The donor was not found, or is archived.");

  let opportunityId = action.opportunityId ?? null;
  if (action.expectedPaymentId) {
    const [payment] = (await exec.execute<{ opp: string }>(sql`
      SELECT pledge_or_opportunity_id AS opp FROM pledge_expected_payments WHERE id = ${action.expectedPaymentId}`)).rows;
    if (!payment) throw new ActivityMutationError(404, "Expected payment not found.");
    if (opportunityId && opportunityId !== payment.opp) {
      throw new ActivityMutationError(400, "That expected payment belongs to a different pledge.");
    }
    opportunityId = payment.opp;
  }
  let warning: string | undefined;
  if (opportunityId) {
    const [opp] = (await exec.execute<{
      organization_id: string | null; individual_giver_person_id: string | null; household_id: string | null;
      archived: boolean; loss_type: string | null; finalized: boolean; loan_or_grant: string; allocations: number;
    }>(sql`
      SELECT o.organization_id, o.individual_giver_person_id, o.household_id, o.archived_at IS NOT NULL AS archived,
             o.loss_type::text, (o.pledge_committed_at IS NOT NULL OR (o.commitment_path IS NULL AND o.written_pledge)) AS finalized,
             o.loan_or_grant::text,
             (SELECT count(*)::int FROM pledge_allocations pa WHERE pa.pledge_or_opportunity_id = o.id) AS allocations
      FROM opportunities_and_pledges o WHERE o.id = ${opportunityId}`)).rows;
    if (!opp) throw new ActivityMutationError(404, "Opportunity or pledge not found.");
    if (opp.archived) throw new ActivityMutationError(409, "Restore this pledge before recording a payment against it.");
    if (opp.loss_type) throw new ActivityMutationError(409, "This opportunity is marked lost or dormant. Reopen it before recording money against it.");
    if (opp.loan_or_grant !== "grant") throw new ActivityMutationError(409, "Loans are out of scope for reconciliation gifts.");
    if (opp.organization_id !== donor.organizationId || opp.individual_giver_person_id !== donor.individualGiverPersonId
      || opp.household_id !== donor.householdId) {
      throw new ActivityMutationError(409, "The gift's donor must be the opportunity's donor.", "donor_mismatch");
    }
    if (opp.finalized && action.opportunityTransition === "gift") {
      throw new ActivityMutationError(409, "This record is already a pledge. Record the money as a pledge payment (leave out opportunityTransition).");
    }
    if (!opp.finalized && !action.opportunityTransition) {
      throw new ActivityMutationError(409,
        "This opportunity is still open. Set opportunityTransition: gift (a one-time gift that arrived) or pledge (a pledge whose first payment this is).",
        "opportunity_transition_required");
    }
    if (!action.allocations && opp.allocations === 0) {
      throw new ActivityMutationError(400, "That pledge has no allocations to copy. Give allocations for the gift.");
    }
  } else if (action.opportunityTransition) {
    throw new ActivityMutationError(400, "opportunityTransition goes with opportunityId.");
  } else if (!action.allocations) {
    throw new ActivityMutationError(400, "Give allocations for the gift (or an opportunityId whose allocations it copies).");
  }
  if (action.allocations) {
    const total = action.allocations.reduce((t, a) => t + cents(Number(a.amount)), 0);
    if (total !== cents(Number(action.amount))) {
      throw new ActivityMutationError(400, `Allocations add up to ${(total / 100).toFixed(2)}, not the gift amount ${action.amount}.`);
    }
    for (const a of action.allocations) {
      assertNewExpenseAmount({ subAmount: a.amount, newExpenseAmount: a.newExpenseAmount });
    }
    const ids = (key: "entityId" | "grantYear" | "fundableProjectId") =>
      [...new Set(action.allocations!.map((a) => a[key]).filter((v): v is string => !!v))];
    for (const [table, key, label] of [
      ["entities", "entityId", "entity"], ["fiscal_years", "grantYear", "fiscal year"], ["fundable_projects", "fundableProjectId", "fundable project"],
    ] as const) {
      const wanted = ids(key);
      if (!wanted.length) continue;
      const found = (await exec.execute<{ id: string }>(sql`SELECT id FROM ${sql.raw(table)} WHERE id = ANY(${textArray(wanted)})`)).rows;
      const missing = wanted.filter((w) => !found.some((f) => f.id === w));
      if (missing.length) throw new ActivityMutationError(404, `Unknown ${label}: ${missing.join(", ")}.`);
    }
  } else {
    warning = "Allocations will be copied from the pledge, scaled to this amount. Check them on the gift afterwards.";
  }
  return { donor, opportunityId, warning };
}

/** Pure planning over the loaded groups. Throws ActivityMutationError for invalid proposals. */
export async function planFixes(
  actions: FixAction[],
  groups: MatchGroup[],
  exec: Executor,
): Promise<Plan> {
  const byId = new Map<string, MatchGroup>(groups.map((group) => [group.id, group]));
  const sourceGroup = new Map<string, string>();
  for (const group of groups) for (const m of group.members) sourceGroup.set(`${m.sourceType}:${m.sourceId}`, group.id);

  const state = new Map<string, StateGroup>();
  const refs = new Map<string, string>();
  /** Implicit group id → the real group it became earlier in this proposal. */
  const promotedTo = new Map<string, string>();
  const effects: Effect[] = [];
  const warnings: string[] = [];
  const touchedSources: Array<[MemberSource, string]> = [];
  const touchedAdjustments: string[] = [];
  const touchedReviews: string[] = [];
  const before: Plan["before"] = {};

  const adjustmentRows = async (groupId: string) => (await exec.execute<{ id: string; kind: string; amount: string }>(sql`
    SELECT id, kind::text, amount::text FROM reconciliation_group_adjustments
    WHERE group_id = ${groupId} AND archived_at IS NULL`)).rows;

  async function materialize(groupId: string): Promise<StateGroup> {
    const existing = state.get(groupId);
    if (existing) return existing;
    const loaded = byId.get(groupId);
    if (!loaded) throw new ActivityMutationError(404, `Reconciliation group ${groupId} was not found.`);
    const group: StateGroup = {
      id: loaded.id, isNew: false, explicit: loaded.explicit, note: loaded.note,
      notFundraisingReason: loaded.notFundraisingReason, needsReview: loaded.needsReview,
      members: [...loaded.members],
      adjustments: loaded.explicit
        ? (await adjustmentRows(loaded.id)).map((a) => ({ id: a.id, kind: a.kind, amount: numberOf(a.amount), archived: false, isNew: false }))
        : [],
      archived: false,
    };
    state.set(groupId, group);
    before[groupId] = statusOf(group);
    return group;
  }

  async function resolveGroup(ref: string): Promise<StateGroup> {
    if (ref.startsWith("new:")) {
      const realId = refs.get(ref.slice(4));
      if (!realId) throw new ActivityMutationError(400, `${ref} is used before its create_group action.`);
      return state.get(realId)!;
    }
    const promoted = promotedTo.get(ref);
    if (promoted) return state.get(promoted)!;
    const group = await materialize(ref);
    if (group.archived) throw new ActivityMutationError(409, `Group ${ref} is merged away earlier in this proposal.`);
    return group;
  }

  function findMember(type: MemberSource, sourceId: string): { group: StateGroup; member: MatchMember } | null {
    for (const group of state.values()) {
      const member = group.members.find((m) => m.sourceType === type && m.sourceId === sourceId);
      if (member && !group.archived) return { group, member };
    }
    return null;
  }

  async function locate(type: MemberSource, sourceId: string) {
    const inState = findMember(type, sourceId);
    if (inState) return inState;
    const owner = sourceGroup.get(`${type}:${sourceId}`);
    if (!owner) throw new ActivityMutationError(404, `No ${type} record ${sourceId} was found.`);
    const group = await materialize(owner);
    const member = group.members.find((m) => m.sourceType === type && m.sourceId === sourceId)!;
    return { group, member };
  }

  for (const action of actions) {
    switch (action.type) {
      case "create_group": {
        if (refs.has(action.ref)) throw new ActivityMutationError(400, `new:${action.ref} is created twice.`);
        const realId = `rmg_${nanoid()}`;
        refs.set(action.ref, realId);
        state.set(realId, {
          id: realId, isNew: true, explicit: true, note: action.note ?? null, notFundraisingReason: null,
          needsReview: false, members: [], adjustments: [], archived: false,
        });
        effects.push({ type: "create_group", ref: action.ref, groupId: realId, note: action.note ?? null });
        break;
      }
      case "add_member": {
        if (!memberSourceSet.has(action.sourceType)) throw new ActivityMutationError(400, "Unknown source type.");
        let target = await resolveGroup(action.groupId);
        const { group: current, member } = await locate(action.sourceType, action.sourceId);
        if (current.id === target.id) throw new ActivityMutationError(400, `${action.sourceType} ${action.sourceId} is already in that group.`);
        if (current.explicit && !action.moveFromCurrentGroup) {
          throw new ActivityMutationError(409,
            `${action.sourceType} ${action.sourceId} is already in group ${current.id}. Set moveFromCurrentGroup or merge the groups.`);
        }
        if (!target.explicit) {
          // Adding to an implicit single-record group turns it into a real group.
          const implicit = parseImplicitGroupId(target.id)!;
          const realId = `rmg_${nanoid()}`;
          const promoted: StateGroup = { ...target, id: realId, isNew: true, explicit: true, members: [...target.members] };
          target.archived = true;
          promotedTo.set(target.id, realId);
          state.set(realId, promoted);
          effects.push({ type: "create_group", groupId: realId, fromImplicit: target.id });
          effects.push({ type: "add_member", groupId: realId, sourceType: implicit.sourceType, sourceId: implicit.sourceId });
          touchedSources.push([implicit.sourceType, implicit.sourceId]);
          target = promoted;
        }
        current.members = current.members.filter((m) => m !== member);
        if (current.explicit) effects.push({ type: "remove_member", groupId: current.id, sourceType: action.sourceType, sourceId: action.sourceId });
        else current.archived = true;
        target.members.push(member);
        effects.push({ type: "add_member", groupId: target.id, sourceType: action.sourceType, sourceId: action.sourceId });
        touchedSources.push([action.sourceType, action.sourceId]);
        break;
      }
      case "remove_member": {
        const { group, member } = await locate(action.sourceType, action.sourceId);
        if (!group.explicit) throw new ActivityMutationError(400, `${action.sourceType} ${action.sourceId} is not in a group.`);
        group.members = group.members.filter((m) => m !== member);
        effects.push({ type: "remove_member", groupId: group.id, sourceType: action.sourceType, sourceId: action.sourceId });
        touchedSources.push([action.sourceType, action.sourceId]);
        break;
      }
      case "merge_groups": {
        const from = await resolveGroup(action.fromGroupId);
        let into = await resolveGroup(action.intoGroupId);
        if (from.id === into.id) throw new ActivityMutationError(400, "A group can't be merged into itself.");
        if (!into.explicit) {
          const implicit = parseImplicitGroupId(into.id)!;
          const realId = `rmg_${nanoid()}`;
          const promoted: StateGroup = { ...into, id: realId, isNew: true, explicit: true, members: [...into.members] };
          into.archived = true;
          promotedTo.set(into.id, realId);
          state.set(realId, promoted);
          effects.push({ type: "create_group", groupId: realId, fromImplicit: into.id });
          effects.push({ type: "add_member", groupId: realId, sourceType: implicit.sourceType, sourceId: implicit.sourceId });
          touchedSources.push([implicit.sourceType, implicit.sourceId]);
          into = promoted;
        }
        for (const member of from.members) {
          if (from.explicit) effects.push({ type: "remove_member", groupId: from.id, sourceType: member.sourceType, sourceId: member.sourceId });
          effects.push({ type: "add_member", groupId: into.id, sourceType: member.sourceType, sourceId: member.sourceId });
          touchedSources.push([member.sourceType, member.sourceId]);
        }
        into.members.push(...from.members);
        for (const adjustment of from.adjustments.filter((a) => !a.archived)) {
          effects.push({ type: "move_adjustment", adjustmentId: adjustment.id, fromGroupId: from.id, toGroupId: into.id });
          touchedAdjustments.push(adjustment.id);
          into.adjustments.push({ ...adjustment, isNew: true });
          adjustment.archived = true;
        }
        if (from.notFundraisingReason && !into.notFundraisingReason) {
          warnings.push(`Group ${from.id} was marked not fundraising (${from.notFundraisingReason}); the merged group is not. Set it again if that still applies.`);
        }
        if (from.explicit) effects.push({ type: "retire_group", groupId: from.id, mergedInto: into.id });
        from.members = [];
        from.archived = true;
        break;
      }
      case "add_adjustment": {
        const group = await resolveGroup(action.groupId);
        if (action.source === "manual" && !action.note) throw new ActivityMutationError(400, "A manual adjustment needs a note.");
        if (action.giftId && !group.members.some((m) => m.sourceType === "gift" && m.sourceId === action.giftId)) {
          throw new ActivityMutationError(400, "giftId must be a gift in the same group.");
        }
        const target = group.explicit ? group : await promoteForWrite(group);
        const adjustmentId = `rga_${nanoid()}`;
        target.adjustments.push({ id: adjustmentId, kind: action.kind, amount: Number(action.amount), archived: false, isNew: true });
        effects.push({ type: "add_adjustment", groupId: target.id, adjustmentId, kind: action.kind, amount: action.amount,
          source: action.source, giftId: action.giftId ?? null, note: action.note ?? null });
        break;
      }
      case "archive_adjustment": {
        let found: StateGroup | undefined;
        for (const group of state.values()) if (group.adjustments.some((a) => a.id === action.adjustmentId && !a.archived)) found = group;
        if (!found) {
          const [row] = (await exec.execute<{ group_id: string }>(sql`
            SELECT group_id FROM reconciliation_group_adjustments WHERE id = ${action.adjustmentId} AND archived_at IS NULL`)).rows;
          if (!row) throw new ActivityMutationError(404, "Active adjustment not found.");
          found = await materialize(row.group_id);
        }
        found.adjustments.find((a) => a.id === action.adjustmentId)!.archived = true;
        effects.push({ type: "archive_adjustment", groupId: found.id, adjustmentId: action.adjustmentId });
        touchedAdjustments.push(action.adjustmentId);
        break;
      }
      case "set_not_fundraising":
      case "set_group_note": {
        const resolved = await resolveGroup(action.groupId);
        const group = resolved.explicit ? resolved : await promoteForWrite(resolved);
        if (action.type === "set_not_fundraising") {
          effects.push({ type: action.type, groupId: group.id, from: group.notFundraisingReason, to: action.reason });
          group.notFundraisingReason = action.reason;
        } else {
          effects.push({ type: action.type, groupId: group.id, from: group.note, to: action.note });
          group.note = action.note;
        }
        break;
      }
      case "resolve_review": {
        const [row] = (await exec.execute<{ group_id: string; resolved_at: string | null }>(sql`
          SELECT group_id, resolved_at::text FROM reconciliation_group_conversion_reviews WHERE id = ${action.reviewId}`)).rows;
        if (!row) throw new ActivityMutationError(404, "Review item not found.");
        if (row.resolved_at) throw new ActivityMutationError(409, "That review item is already resolved.");
        const group = await materialize(row.group_id);
        group.needsReview = false;
        effects.push({ type: "resolve_review", groupId: group.id, reviewId: action.reviewId, note: action.note });
        touchedReviews.push(action.reviewId);
        break;
      }
      case "create_gift": {
        const resolved = await resolveGroup(action.groupId);
        const money = resolved.members.filter((m) => MONEY_SOURCES.has(m.sourceType));
        if (money.length === 0) {
          throw new ActivityMutationError(409,
            "A gift can only be created in a group that holds the money: a bank deposit or Stripe record. Add the money record to the group first.",
            "gift_without_money");
        }
        const checked = await checkCreateGift(action, exec);
        const group = resolved.explicit ? resolved : await promoteForWrite(resolved);
        const dateReceived = action.dateReceived
          ?? money.map((m) => m.occurredOn).filter((d): d is string => !!d).sort().at(-1) ?? null;
        if (!dateReceived) throw new ActivityMutationError(400, "Give dateReceived: the money record has no date.");
        const freeze = await resolveGiftFreeze(undefined, dateReceived);
        if (freeze.frozen) {
          throw new ActivityMutationError(409, "That date falls in a fiscal year closed for audit; a gift can't be created there.", "fiscal_year_closed");
        }
        const giftId = newId();
        const giftMember: MatchMember = {
          sourceType: "gift", sourceId: giftId, amount: Number(action.amount), occurredOn: dateReceived,
          label: action.name ?? null, offBooks: false, feeAmount: 0, refundAmount: 0,
          coding: { entityId: null, objectCode: null, revenueLocation: null, revenueClass: null },
        };
        const candidate = [...group.members, giftMember];
        const moneyNet = groupMoneyNet(candidate)!;
        const { totals } = deriveGroup(candidate, adjustmentTotals(group), group.notFundraisingReason, group.needsReview);
        const accounted = totals.giftTotal - totals.feeAdjustments + (totals.explainedBankPortions ?? 0);
        if (cents(accounted) > cents(moneyNet)) {
          throw new ActivityMutationError(409,
            `This gift would push the group over its money: gifts less fees would be ${accounted.toFixed(2)} against ${moneyNet.toFixed(2)} received.`,
            "gift_over_group_total", { moneyNet: moneyNet.toFixed(2), giftsLessFees: accounted.toFixed(2) });
        }
        group.members.push(giftMember);
        effects.push({
          type: "create_gift", groupId: group.id, giftId, donor: checked.donor, amount: action.amount, dateReceived,
          name: action.name ?? null, opportunityId: checked.opportunityId, expectedPaymentId: action.expectedPaymentId ?? null,
          opportunityTransition: action.opportunityTransition ?? null, allocations: action.allocations ?? null,
          note: action.note ?? null,
        });
        effects.push({ type: "add_member", groupId: group.id, sourceType: "gift", sourceId: giftId });
        if (checked.warning) warnings.push(checked.warning);
        break;
      }
      case "create_qbo_todo": {
        const resolved = await resolveGroup(action.groupId);
        const group = resolved.explicit ? resolved : await promoteForWrite(resolved);
        effects.push({ type: "create_qbo_todo", groupId: group.id, todoId: `qbt_${nanoid()}`, kind: action.kind, instructions: action.instructions });
        break;
      }
    }
  }

  async function promoteForWrite(group: StateGroup): Promise<StateGroup> {
    const implicit = parseImplicitGroupId(group.id)!;
    const realId = `rmg_${nanoid()}`;
    const promoted: StateGroup = { ...group, id: realId, isNew: true, explicit: true, members: [...group.members] };
    group.archived = true;
    promotedTo.set(group.id, realId);
    state.set(realId, promoted);
    effects.push({ type: "create_group", groupId: realId, fromImplicit: group.id });
    effects.push({ type: "add_member", groupId: realId, sourceType: implicit.sourceType, sourceId: implicit.sourceId });
    touchedSources.push([implicit.sourceType, implicit.sourceId]);
    return promoted;
  }

  const after: Plan["after"] = {};
  for (const group of state.values()) {
    if (!group.explicit && group.archived) continue;
    after[group.id] = { ...statusOf(group), archived: group.archived };
  }
  return {
    effects, before, after, warnings,
    touched: {
      groupIds: [...state.values()].filter((g) => !g.isNew && g.explicit).map((g) => g.id),
      sources: touchedSources, adjustmentIds: touchedAdjustments, reviewIds: touchedReviews,
    },
  };
}

/** Hash of every row the plan depends on. Computed identically at preview and apply. */
export async function fingerprint(exec: Executor, touched: Plan["touched"]): Promise<string> {
  const groupIds = [...new Set(touched.groupIds)].sort();
  const sources = [...new Set(touched.sources.map(([t, s]) => `${t}:${s}`))].sort();
  const [groups, members, sourceOwners, adjustments, reviews] = await Promise.all([
    exec.execute(sql`SELECT id, note, not_fundraising_reason, archived_at::text FROM reconciliation_groups
      WHERE id = ANY(${textArray(groupIds)}) ORDER BY id`),
    exec.execute(sql`SELECT group_id, source_type::text, source_id FROM reconciliation_group_members
      WHERE group_id = ANY(${textArray(groupIds)}) AND archived_at IS NULL ORDER BY group_id, source_type, source_id`),
    exec.execute(sql`SELECT source_type::text || ':' || source_id AS key, group_id FROM reconciliation_group_members
      WHERE source_type::text || ':' || source_id = ANY(${textArray(sources)}) AND archived_at IS NULL ORDER BY 1`),
    exec.execute(sql`SELECT id, group_id, amount::text, kind::text FROM reconciliation_group_adjustments
      WHERE (group_id = ANY(${textArray(groupIds)}) OR id = ANY(${textArray(touched.adjustmentIds)})) AND archived_at IS NULL ORDER BY id`),
    exec.execute(sql`SELECT id, resolved_at::text FROM reconciliation_group_conversion_reviews
      WHERE id = ANY(${textArray(touched.reviewIds)}) ORDER BY id`),
  ]);
  return createHash("sha256").update(JSON.stringify([
    groups.rows, members.rows, sourceOwners.rows, adjustments.rows, reviews.rows,
  ])).digest("hex").slice(0, 32);
}

export async function previewFixes(actions: FixAction[], principal: Principal) {
  const groups = await loadGroups({ viewer: principal });
  const plan = await planFixes(actions, groups, db);
  return {
    fingerprint: await fingerprint(db, plan.touched),
    warnings: plan.warnings,
    before: plan.before,
    after: plan.after,
    effects: plan.effects,
  };
}

type ChangeSet = {
  createdGroups: string[];
  insertedMembers: string[];
  archivedMembers: string[];
  retiredGroups: string[];
  insertedAdjustments: string[];
  archivedAdjustments: string[];
  groupFieldChanges: Array<{ groupId: string; field: "note" | "not_fundraising_reason"; from: string | null }>;
  resolvedReviews: string[];
  createdTodos: string[];
  /** Gifts this change set created (undo archives them). Absent on change sets from before create_gift. */
  createdGifts?: string[];
  /** Opportunity fields as they were before a create_gift moved its lifecycle (undo restores them). */
  opportunityBefore?: Array<{ id: string; fields: Record<string, unknown>; after: Record<string, unknown>; allocationStatuses: Array<{ id: string; status: string | null }> }>;
};

const OPP_LIFECYCLE_FIELDS = ["awardedAmount", "commitmentPath", "verbalCommitmentAt", "pledgeCommittedAt", "writtenPledge"] as const;
const snapshot = (row: Record<string, unknown>) =>
  Object.fromEntries(OPP_LIFECYCLE_FIELDS.map((key) => [key, row[key] ?? null]));

/**
 * Create one CRM gift inside an apply. Mirrors the app's mint paths: the
 * opportunity is locked and its lifecycle moved by the shared transition
 * rule, the header and its allocations land together, and the gift becomes a
 * member of the group holding the money (the add_member effect that follows).
 * It never creates or edits a bank, QuickBooks, Stripe or Donorbox record.
 */
async function applyCreateGift(tx: Tx, effect: Effect, userId: string, req: Request, change: ChangeSet) {
  const giftId = effect.giftId as string;
  const donor = effect.donor as DonorColumns;
  const amount = effect.amount as string;
  const dateReceived = effect.dateReceived as string;
  const opportunityId = (effect.opportunityId as string | null) ?? null;
  const allocations = (effect.allocations as GiftAllocationInput[] | null) ?? null;
  try {
    if (opportunityId) {
      const opp = await lockAndValidateOpportunityForReceivedPayment(tx, opportunityId);
      const before = snapshot(opp as unknown as Record<string, unknown>);
      const allocationStatuses = (await tx.execute<{ id: string; status: string | null }>(sql`
        SELECT id, status::text FROM pledge_allocations WHERE pledge_or_opportunity_id = ${opportunityId}`)).rows;
      const updated = await applyOpportunityPaymentTransition(tx, opp,
        (effect.opportunityTransition as "gift" | "pledge" | null) ?? null, dateReceived, amount);
      const after = snapshot(updated as unknown as Record<string, unknown>);
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        change.opportunityBefore!.push({ id: opportunityId, fields: before, after, allocationStatuses });
      }
    }
  } catch (error) {
    if (error instanceof ReconcileAbort) {
      throw new ActivityMutationError(error.httpStatus, String(error.payload.message ?? "The opportunity can't take this payment."),
        String(error.payload.error ?? "opportunity_refused"));
    }
    throw error;
  }
  await tx.insert(giftsAndPayments).values({
    id: giftId,
    name: (effect.name as string | null) ?? null,
    details: (effect.note as string | null) ?? null,
    amount,
    dateReceived,
    ...donor,
    loanOrGrant: "grant",
    ...(opportunityId ? { opportunityId } : {}),
    ownerUserId: userId,
  });
  if (allocations) {
    await tx.insert(giftAllocations).values(allocations.map((a) => ({
      id: newId(), giftId, subAmount: a.amount, newExpenseAmount: a.newExpenseAmount ?? null,
      grantYear: a.grantYear ?? null, entityId: a.entityId ?? null, intendedUsage: a.intendedUsage ?? null,
      fundableProjectId: a.fundableProjectId ?? null,
      ...(a.regionalRestrictionType ? { regionalRestrictionType: a.regionalRestrictionType } : {}),
      ...(a.otherRestrictionType ? { otherRestrictionType: a.otherRestrictionType } : {}),
      ...(a.timeRestrictionType ? { timeRestrictionType: a.timeRestrictionType } : {}),
      ...(a.countsTowardGoal === undefined ? {} : { countsTowardGoal: a.countsTowardGoal }),
      purposeVerbatim: a.purposeVerbatim ?? null,
    })));
  } else {
    await copyPledgeAllocationsToGift(tx, opportunityId!, giftId, amount);
  }
  await assertGiftHasAllocations(tx, giftId);
  change.createdGifts!.push(giftId);
  await recordAudit(tx, req, {
    action: "create", entityType: "gift", entityId: giftId,
    summary: "Created gift from reconciliation through the CRM connector",
    metadata: {
      source: "chief-of-staff", tool: "apply_reconciliation_fixes", groupId: effect.groupId,
      opportunityId, expectedPaymentId: effect.expectedPaymentId ?? null,
      opportunityTransition: effect.opportunityTransition ?? null, amount, dateReceived,
    },
  });
}

/** Post-commit: pledge totals and lifecycle, and the donor's next-step signal. */
async function afterGiftChanges(effects: Effect[]) {
  const created = effects.filter((e) => e.type === "create_gift");
  if (!created.length) return;
  await applyDerivedOppFieldsMany(...created.map((e) => e.opportunityId as string | null).filter((v): v is string => !!v));
  for (const e of created) {
    const donor = e.donor as DonorColumns;
    enqueueDonorSignal({ organizationId: donor.organizationId, individualGiverPersonId: donor.individualGiverPersonId });
  }
}

export async function applyFixes(
  actions: FixAction[],
  expectedFingerprint: string,
  principal: Principal,
  req: Request,
  requireActive: (tx: Tx) => Promise<{ role: string }>,
) {
  const groups = await loadGroups({ viewer: principal });
  let applied: Effect[] = [];
  const out = await db.transaction(async (tx) => {
    await requireActive(tx);
    await tx.execute(sql`SET LOCAL statement_timeout = '20s'`);
    const plan = await planFixes(actions, groups, tx);
    applied = plan.effects;
    if (plan.touched.groupIds.length > 0) {
      await tx.execute(sql`SELECT id FROM reconciliation_groups WHERE id = ANY(${textArray(plan.touched.groupIds)}) FOR UPDATE`);
    }
    if (await fingerprint(tx, plan.touched) !== expectedFingerprint) {
      throw new ActivityMutationError(409,
        "These groups changed since the preview. Run propose_reconciliation_fixes again and review the new preview.", "stale_proposal");
    }
    const userId = principal.id;
    const change: ChangeSet = {
      createdGroups: [], insertedMembers: [], archivedMembers: [], retiredGroups: [], insertedAdjustments: [],
      archivedAdjustments: [], groupFieldChanges: [], resolvedReviews: [], createdTodos: [],
      createdGifts: [], opportunityBefore: [],
    };
    for (const effect of plan.effects) {
      switch (effect.type) {
        case "create_group":
          await tx.execute(sql`INSERT INTO reconciliation_groups (id, note, created_by_user_id, updated_by_user_id)
            VALUES (${effect.groupId as string}, ${(effect.note as string | null) ?? null}, ${userId}, ${userId})`);
          change.createdGroups.push(effect.groupId as string);
          break;
        case "add_member": {
          const memberId = `rmgm_${nanoid()}`;
          try {
            await tx.execute(sql`INSERT INTO reconciliation_group_members (id, group_id, source_type, source_id, created_by_user_id)
              VALUES (${memberId}, ${effect.groupId as string}, ${effect.sourceType as string}::reconciliation_group_member_source_type,
                ${effect.sourceId as string}, ${userId})`);
          } catch (error) {
            const code = (error as { code?: string; cause?: { code?: string } }).code ?? (error as { cause?: { code?: string } }).cause?.code;
            if (code === "23505") throw new ActivityMutationError(409, `${String(effect.sourceType)} ${String(effect.sourceId)} is already in another group.`);
            throw error;
          }
          change.insertedMembers.push(memberId);
          break;
        }
        case "remove_member": {
          const rows = (await tx.execute<{ id: string }>(sql`UPDATE reconciliation_group_members SET archived_at = now()
            WHERE group_id = ${effect.groupId as string} AND source_type = ${effect.sourceType as string}::reconciliation_group_member_source_type
              AND source_id = ${effect.sourceId as string} AND archived_at IS NULL RETURNING id`)).rows;
          change.archivedMembers.push(...rows.map((r) => r.id));
          break;
        }
        case "move_adjustment": {
          const [old] = (await tx.execute<{ gift_id: string | null; kind: string; amount: string; source: string; note: string | null }>(sql`
            UPDATE reconciliation_group_adjustments SET archived_at = now()
            WHERE id = ${effect.adjustmentId as string} AND archived_at IS NULL
            RETURNING gift_id, kind::text, amount::text, source::text, note`)).rows;
          if (!old) throw new ActivityMutationError(409, "An adjustment changed during the merge.");
          const newId = `rga_${nanoid()}`;
          await tx.execute(sql`INSERT INTO reconciliation_group_adjustments (id, group_id, gift_id, kind, amount, source, note, created_by_user_id)
            VALUES (${newId}, ${effect.toGroupId as string}, ${old.gift_id}, ${old.kind}::reconciliation_group_adjustment_kind,
              ${old.amount}::numeric, ${old.source}::reconciliation_group_adjustment_source, ${old.note}, ${userId})`);
          change.archivedAdjustments.push(effect.adjustmentId as string);
          change.insertedAdjustments.push(newId);
          break;
        }
        case "retire_group":
          await tx.execute(sql`UPDATE reconciliation_groups SET archived_at = now(), updated_by_user_id = ${userId}, updated_at = now()
            WHERE id = ${effect.groupId as string} AND archived_at IS NULL`);
          change.retiredGroups.push(effect.groupId as string);
          break;
        case "add_adjustment":
          await tx.execute(sql`INSERT INTO reconciliation_group_adjustments (id, group_id, gift_id, kind, amount, source, note, created_by_user_id)
            VALUES (${effect.adjustmentId as string}, ${effect.groupId as string}, ${(effect.giftId as string | null) ?? null},
              ${effect.kind as string}::reconciliation_group_adjustment_kind, ${effect.amount as string}::numeric,
              ${effect.source as string}::reconciliation_group_adjustment_source, ${(effect.note as string | null) ?? null}, ${userId})`);
          change.insertedAdjustments.push(effect.adjustmentId as string);
          break;
        case "archive_adjustment":
          await tx.execute(sql`UPDATE reconciliation_group_adjustments SET archived_at = now()
            WHERE id = ${effect.adjustmentId as string} AND archived_at IS NULL`);
          change.archivedAdjustments.push(effect.adjustmentId as string);
          break;
        case "set_not_fundraising":
        case "set_group_note": {
          const field = effect.type === "set_not_fundraising" ? "not_fundraising_reason" : "note";
          await tx.execute(sql`UPDATE reconciliation_groups SET ${sql.raw(field)} = ${(effect.to as string | null) ?? null},
            updated_by_user_id = ${userId}, updated_at = now() WHERE id = ${effect.groupId as string}`);
          change.groupFieldChanges.push({ groupId: effect.groupId as string, field, from: (effect.from as string | null) ?? null });
          break;
        }
        case "resolve_review":
          await tx.execute(sql`UPDATE reconciliation_group_conversion_reviews
            SET resolved_at = now(), resolved_by_user_id = ${userId}, resolution_note = ${effect.note as string}
            WHERE id = ${effect.reviewId as string} AND resolved_at IS NULL`);
          change.resolvedReviews.push(effect.reviewId as string);
          break;
        case "create_gift":
          await applyCreateGift(tx, effect, userId, req, change);
          break;
        case "create_qbo_todo":
          await tx.execute(sql`INSERT INTO qbo_todo_items (id, group_id, kind, instructions, created_by_user_id)
            VALUES (${effect.todoId as string}, ${effect.groupId as string}, ${effect.kind as string}::qbo_todo_item_kind,
              ${JSON.stringify(effect.instructions)}::jsonb, ${userId})`);
          change.createdTodos.push(effect.todoId as string);
          break;
      }
    }
    const changeSetId = `rcs_${nanoid()}`;
    const affectedGroups = [...new Set(plan.effects.map((e) => e.groupId as string | undefined).filter((g): g is string => !!g))];
    await recordAudit(tx, req, {
      action: "reconciliation_apply", entityType: "reconciliation_change_set", entityId: changeSetId,
      summary: `Applied ${actions.length} reconciliation fix(es) through the CRM connector`,
      metadata: { source: "chief-of-staff", tool: "apply_reconciliation_fixes", actions, effects: plan.effects, change, affectedGroups },
    });
    for (const groupId of affectedGroups) {
      await recordAudit(tx, req, {
        action: "update", entityType: "reconciliation_group", entityId: groupId,
        summary: `Reconciliation change set ${changeSetId} through the CRM connector`,
        metadata: { source: "chief-of-staff", tool: "apply_reconciliation_fixes", changeSetId, after: plan.after[groupId] ?? null },
      });
    }
    const createdGifts = plan.effects.filter((e) => e.type === "create_gift").map((e) => e.giftId as string);
    return { changeSetId, groups: plan.after, warnings: plan.warnings, ...(createdGifts.length ? { createdGifts } : {}) };
  });
  await afterGiftChanges(applied);
  return out;
}

export async function undoFixes(
  changeSetId: string,
  principal: Principal,
  req: Request,
  requireActive: (tx: Tx) => Promise<{ role: string }>,
) {
  let rederive: string[] = [];
  const out = await db.transaction(async (tx) => {
    await requireActive(tx);
    const [row] = (await tx.execute<{ metadata: { change: ChangeSet; actions: FixAction[]; affectedGroups: string[] } }>(sql`
      SELECT metadata FROM audit_log
      WHERE entity_type = 'reconciliation_change_set' AND entity_id = ${changeSetId} AND action = 'reconciliation_apply'
      LIMIT 1`)).rows;
    if (!row) throw new ActivityMutationError(404, "Change set not found.");
    const [undone] = (await tx.execute(sql`SELECT 1 FROM audit_log
      WHERE entity_type = 'reconciliation_change_set' AND entity_id = ${changeSetId} AND action = 'reconciliation_undo' LIMIT 1`)).rows;
    if (undone) throw new ActivityMutationError(409, "That change set was already undone.");
    const { change, actions } = row.metadata;
    // Refuse if anything this change set wrote has since been changed again.
    const stillActive = async (table: string, ids: string[]) => ids.length === 0 ? true
      : Number((await tx.execute<{ n: string }>(sql`SELECT count(*)::text AS n FROM ${sql.raw(table)}
          WHERE id = ANY(${textArray(ids)}) AND archived_at IS NULL`)).rows[0].n) === ids.length;
    const stillArchived = async (table: string, ids: string[]) => ids.length === 0 ? true
      : Number((await tx.execute<{ n: string }>(sql`SELECT count(*)::text AS n FROM ${sql.raw(table)}
          WHERE id = ANY(${textArray(ids)}) AND archived_at IS NOT NULL`)).rows[0].n) === ids.length;
    const ok = await stillActive("reconciliation_group_members", change.insertedMembers)
      && await stillActive("reconciliation_group_adjustments", change.insertedAdjustments)
      && await stillArchived("reconciliation_group_members", change.archivedMembers)
      && await stillArchived("reconciliation_group_adjustments", change.archivedAdjustments)
      && await stillArchived("reconciliation_groups", change.retiredGroups)
      && await stillActive("gifts_and_payments", change.createdGifts ?? []);
    if (!ok) throw new ActivityMutationError(409, "Records in this change set were changed again later. Undo the later change first, or fix it by hand.");
    for (const opp of change.opportunityBefore ?? []) {
      const [current] = (await tx.execute<Record<string, unknown>>(sql`
        SELECT awarded_amount::text AS "awardedAmount", commitment_path::text AS "commitmentPath",
               verbal_commitment_at::text AS "verbalCommitmentAt", pledge_committed_at::text AS "pledgeCommittedAt",
               written_pledge AS "writtenPledge"
        FROM opportunities_and_pledges WHERE id = ${opp.id} FOR UPDATE`)).rows;
      const same = current && OPP_LIFECYCLE_FIELDS.every((key) =>
        String(current[key] ?? "") === String(opp.after[key] ?? "") ||
        (key === "awardedAmount" && Number(current[key] ?? 0) === Number(opp.after[key] ?? 0)));
      if (!same) throw new ActivityMutationError(409, "The opportunity this change set moved was edited again later. Undo that edit first, or fix it by hand.");
    }
    const userId = principal.id;
    await tx.execute(sql`UPDATE reconciliation_group_members SET archived_at = now() WHERE id = ANY(${textArray(change.insertedMembers)})`);
    await tx.execute(sql`UPDATE reconciliation_group_adjustments SET archived_at = now() WHERE id = ANY(${textArray(change.insertedAdjustments)})`);
    await tx.execute(sql`UPDATE reconciliation_groups SET archived_at = NULL, updated_by_user_id = ${userId}, updated_at = now()
      WHERE id = ANY(${textArray(change.retiredGroups)})`);
    try {
      await tx.execute(sql`UPDATE reconciliation_group_members SET archived_at = NULL WHERE id = ANY(${textArray(change.archivedMembers)})`);
    } catch (error) {
      const code = (error as { code?: string; cause?: { code?: string } }).code ?? (error as { cause?: { code?: string } }).cause?.code;
      if (code === "23505") throw new ActivityMutationError(409, "A record from this change set is now in another group. Undo that change first.");
      throw error;
    }
    await tx.execute(sql`UPDATE reconciliation_group_adjustments SET archived_at = NULL WHERE id = ANY(${textArray(change.archivedAdjustments)})`);
    for (const fieldChange of [...change.groupFieldChanges].reverse()) {
      await tx.execute(sql`UPDATE reconciliation_groups SET ${sql.raw(fieldChange.field)} = ${fieldChange.from},
        updated_by_user_id = ${userId}, updated_at = now() WHERE id = ${fieldChange.groupId}`);
    }
    await tx.execute(sql`UPDATE reconciliation_group_conversion_reviews
      SET resolved_at = NULL, resolved_by_user_id = NULL, resolution_note = NULL WHERE id = ANY(${textArray(change.resolvedReviews)})`);
    const createdGifts = change.createdGifts ?? [];
    if (createdGifts.length) {
      const archived = (await tx.execute<{ id: string; opportunity_id: string | null }>(sql`
        UPDATE gifts_and_payments SET archived_at = now(), updated_at = now()
        WHERE id = ANY(${textArray(createdGifts)}) AND archived_at IS NULL RETURNING id, opportunity_id`)).rows;
      rederive.push(...archived.map((g) => g.opportunity_id).filter((v): v is string => !!v));
      for (const giftId of createdGifts) {
        await recordAudit(tx, req, {
          action: "archive", entityType: "gift", entityId: giftId,
          summary: `Archived gift: undid reconciliation change set ${changeSetId}`,
          metadata: { source: "chief-of-staff", tool: "undo_reconciliation_fixes", changeSetId },
        });
      }
    }
    for (const opp of change.opportunityBefore ?? []) {
      const f = opp.fields;
      await tx.execute(sql`UPDATE opportunities_and_pledges SET
          awarded_amount = ${(f.awardedAmount as string | null) ?? null}::numeric,
          commitment_path = ${(f.commitmentPath as string | null) ?? null}::opportunity_commitment_path,
          verbal_commitment_at = ${(f.verbalCommitmentAt as string | null) ?? null}::date,
          pledge_committed_at = ${(f.pledgeCommittedAt as string | null) ?? null}::date,
          written_pledge = ${(f.writtenPledge as boolean | null) ?? false},
          updated_at = now()
        WHERE id = ${opp.id}`);
      for (const allocation of opp.allocationStatuses) {
        await tx.execute(sql`UPDATE pledge_allocations SET status = ${allocation.status}::pledge_allocation_status, updated_at = now()
          WHERE id = ${allocation.id}`);
      }
      rederive.push(opp.id);
    }
    await tx.execute(sql`UPDATE qbo_todo_items SET dismissed_at = now(), dismissed_by_user_id = ${userId},
      dismiss_reason = ${`Undone with change set ${changeSetId}`} WHERE id = ANY(${textArray(change.createdTodos)}) AND dismissed_at IS NULL`);
    // Groups created by the change set are retired once nothing active is left in them.
    await tx.execute(sql`UPDATE reconciliation_groups g SET archived_at = now(), updated_by_user_id = ${userId}, updated_at = now()
      WHERE g.id = ANY(${textArray(change.createdGroups)}) AND g.archived_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM reconciliation_group_members m WHERE m.group_id = g.id AND m.archived_at IS NULL)`);
    await recordAudit(tx, req, {
      action: "reconciliation_undo", entityType: "reconciliation_change_set", entityId: changeSetId,
      summary: `Undid reconciliation change set ${changeSetId} through the CRM connector`,
      metadata: { source: "chief-of-staff", tool: "undo_reconciliation_fixes" },
    });
    for (const groupId of row.metadata.affectedGroups ?? []) {
      await recordAudit(tx, req, {
        action: "update", entityType: "reconciliation_group", entityId: groupId,
        summary: `Undid reconciliation change set ${changeSetId} through the CRM connector`,
        metadata: { source: "chief-of-staff", tool: "undo_reconciliation_fixes", changeSetId },
      });
    }
    return { changeSetId, undone: true, affectedGroups: row.metadata.affectedGroups ?? [], ...(createdGifts.length ? { archivedGifts: createdGifts } : {}) };
  });
  if (rederive.length) await applyDerivedOppFieldsMany(...new Set(rederive));
  return out;
}

export { sourceType as fixSourceType };
