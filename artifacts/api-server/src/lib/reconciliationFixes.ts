import { createHash } from "node:crypto";
import type { Request } from "express";
import { z } from "zod";
import { sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@workspace/db";
import { ActivityMutationError } from "./activityMutations";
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
    type: z.literal("create_qbo_todo"), groupId: groupRef, kind: z.enum(["enter", "correct"]),
    instructions: z.object({
      date: z.string().max(40).optional(), amount: z.string().max(40).optional(), payer: z.string().max(300).optional(),
      memo: z.string().max(2_000).optional(), account: z.string().max(300).optional(), class: z.string().max(300).optional(),
      location: z.string().max(300).optional(), note: z.string().max(2_000).optional(),
    }).strict(),
  }).strict(),
]);
export type FixAction = z.infer<typeof fixAction>;
export const fixActions = z.array(fixAction).min(1).max(50);

export type Principal = Viewer & { id: string; role: string };

/**
 * Who may do what. QuickBooks-side changes keep the app's finance rule
 * (financeGuard: admin ⊇ finance); everything else is CRM-side matching,
 * open to every connector user (admin, team member, finance).
 */
export function canManageAccounting(role: string) {
  return role === "finance" || role === "admin";
}
export function financeReasonFor(action: FixAction, touchesQbo: boolean): string | null {
  if (action.type === "add_adjustment" && action.kind !== "not_fundraising_portion") {
    return "Fee adjustments change accounting totals.";
  }
  if (action.type === "archive_adjustment") return "Removing an adjustment changes accounting totals.";
  if (touchesQbo) return "This moves a QuickBooks record between groups.";
  return null;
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
  financeRequired: string[];
  touched: { groupIds: string[]; sources: Array<[MemberSource, string]>; adjustmentIds: string[]; reviewIds: string[] };
};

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
  const effects: Effect[] = [];
  const warnings: string[] = [];
  const financeRequired: string[] = [];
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

  const requireFinanceFor = (action: FixAction, touchesQbo: boolean) => {
    const reason = financeReasonFor(action, touchesQbo);
    if (reason) financeRequired.push(`${action.type}: ${reason}`);
  };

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
        requireFinanceFor(action, action.sourceType === "qbo_record");
        break;
      }
      case "remove_member": {
        const { group, member } = await locate(action.sourceType, action.sourceId);
        if (!group.explicit) throw new ActivityMutationError(400, `${action.sourceType} ${action.sourceId} is not in a group.`);
        group.members = group.members.filter((m) => m !== member);
        effects.push({ type: "remove_member", groupId: group.id, sourceType: action.sourceType, sourceId: action.sourceId });
        touchedSources.push([action.sourceType, action.sourceId]);
        requireFinanceFor(action, action.sourceType === "qbo_record");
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
          state.set(realId, promoted);
          effects.push({ type: "create_group", groupId: realId, fromImplicit: into.id });
          effects.push({ type: "add_member", groupId: realId, sourceType: implicit.sourceType, sourceId: implicit.sourceId });
          touchedSources.push([implicit.sourceType, implicit.sourceId]);
          into = promoted;
        }
        const movesQbo = from.members.some((m) => m.sourceType === "qbo_record");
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
        requireFinanceFor(action, movesQbo);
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
        requireFinanceFor(action, false);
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
        requireFinanceFor(action, false);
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
    effects, before, after, warnings, financeRequired,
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
    canApply: plan.financeRequired.length === 0 || canManageAccounting(principal.role),
    financeRequired: plan.financeRequired,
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
};

export async function applyFixes(
  actions: FixAction[],
  expectedFingerprint: string,
  principal: Principal,
  req: Request,
  requireActive: (tx: Tx) => Promise<{ role: string }>,
) {
  const groups = await loadGroups({ viewer: principal });
  return db.transaction(async (tx) => {
    const active = await requireActive(tx);
    await tx.execute(sql`SET LOCAL statement_timeout = '20s'`);
    const plan = await planFixes(actions, groups, tx);
    if (plan.financeRequired.length > 0 && !canManageAccounting(active.role)) {
      throw new ActivityMutationError(403,
        `Only finance-team members (or admins) can apply this: ${plan.financeRequired.join(" ")}`, "finance_role_required");
    }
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
    return { changeSetId, groups: plan.after, warnings: plan.warnings };
  });
}

export async function undoFixes(
  changeSetId: string,
  principal: Principal,
  req: Request,
  requireActive: (tx: Tx) => Promise<{ role: string }>,
) {
  return db.transaction(async (tx) => {
    const active = await requireActive(tx);
    const [row] = (await tx.execute<{ metadata: { change: ChangeSet; actions: FixAction[]; affectedGroups: string[] } }>(sql`
      SELECT metadata FROM audit_log
      WHERE entity_type = 'reconciliation_change_set' AND entity_id = ${changeSetId} AND action = 'reconciliation_apply'
      LIMIT 1`)).rows;
    if (!row) throw new ActivityMutationError(404, "Change set not found.");
    const [undone] = (await tx.execute(sql`SELECT 1 FROM audit_log
      WHERE entity_type = 'reconciliation_change_set' AND entity_id = ${changeSetId} AND action = 'reconciliation_undo' LIMIT 1`)).rows;
    if (undone) throw new ActivityMutationError(409, "That change set was already undone.");
    const { change, actions } = row.metadata;
    const touchesFinance = actions.some((action) => financeReasonFor(action, false))
      || (await tx.execute(sql`SELECT 1 FROM reconciliation_group_members
          WHERE (id = ANY(${textArray(change.insertedMembers)}) OR id = ANY(${textArray(change.archivedMembers)}))
            AND source_type = 'qbo_record' LIMIT 1`)).rows.length > 0;
    if (touchesFinance && !canManageAccounting(active.role)) {
      throw new ActivityMutationError(403, "Only finance-team members (or admins) can undo this change set.", "finance_role_required");
    }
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
      && await stillArchived("reconciliation_groups", change.retiredGroups);
    if (!ok) throw new ActivityMutationError(409, "Records in this change set were changed again later. Undo the later change first, or fix it by hand.");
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
    return { changeSetId, undone: true, affectedGroups: row.metadata.affectedGroups ?? [] };
  });
}

export { sourceType as fixSourceType };
