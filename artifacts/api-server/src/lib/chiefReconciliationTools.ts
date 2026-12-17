import type { Request } from "express";
import { z } from "zod";
import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { ActivityMutationError } from "./activityMutations";
import { setAppUser } from "./appRequest";
import type { ChiefViewer } from "./chiefOfStaffRead";
import { inputSchema } from "./chiefOfStaffSchemas";
import { requireActiveChiefMcpPrincipal } from "./chiefOfStaffPrincipal";
import { maskDonorNameByIdsSql } from "./identityVisibility";
import { isQboTodoOpen } from "./reconciliationMatchStatus";
import { recordAudit } from "./audit";
import {
  groupDetails,
  loadGroups,
  type MatchGroup,
  type MemberSource,
} from "./reconciliationMatchGroups";
import { searchForMatch } from "./reconciliationMatchSearch";
import { applyFixes, canManageAccounting, fixActions, previewFixes, undoFixes, fixSourceType } from "./reconciliationFixes";

/**
 * Reconciliation tools for the per-person CRM connector. Every connector role
 * may read and make any change inside the CRM; only closing a QuickBooks
 * to-do (Finance's record that QuickBooks itself was changed) is finance-only.
 */
const id = z.string().trim().min(1).max(400);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const statusOrFlag = z.enum([
  "balanced", "money_no_gift", "not_booked", "no_money", "out_of_balance", "not_fundraising", "off_books",
  "coding_mismatch", "needs_review",
]);
const page = {
  limit: z.number().int().min(1).max(100).default(25),
  offset: z.number().int().min(0).max(100_000).default(0),
};

export const chiefReconciliationSchemas = {
  reconciliation_status: z.object({ from: date.optional(), to: date.optional() }).strict(),
  list_reconciliation_gaps: z.object({
    ...page,
    statuses: z.array(statusOrFlag).max(9).optional(),
    from: date.optional(), to: date.optional(),
    minGap: z.number().min(0).optional(), maxGap: z.number().min(0).optional(),
    sourceType: fixSourceType.optional(),
    query: z.string().trim().min(1).max(200).optional(),
    sort: z.enum(["date_desc", "date_asc", "gap_desc"]).default("date_desc"),
  }).strict(),
  get_reconciliation_group: z.object({
    groupId: id.optional(), sourceType: fixSourceType.optional(), sourceId: id.optional(),
  }).strict().refine((v) => !!v.groupId || (!!v.sourceType && !!v.sourceId), "Give groupId, or sourceType and sourceId."),
  search_reconciliation_matches: z.object({
    groupId: id.optional(), sourceType: fixSourceType.optional(), sourceId: id.optional(),
    windowDays: z.number().int().min(1).max(365).default(45),
    maxRecords: z.number().int().min(1).max(3).default(3),
    query: z.string().trim().min(1).max(200).optional(),
    amount: z.number().positive().optional(), side: z.enum(["gift", "bank", "quickbooks"]).optional(),
    limit: z.number().int().min(1).max(50).default(15),
  }).strict().refine((v) => !!v.groupId || (!!v.sourceType && !!v.sourceId), "Give groupId, or sourceType and sourceId.")
    .refine((v) => (v.amount === undefined) === (v.side === undefined), "amount and side go together."),
  list_reconciliation_gifts: z.object({
    ...page,
    donor: z.string().trim().min(1).max(200).optional(),
    from: date.optional(), to: date.optional(),
    minAmount: z.number().min(0).optional(), maxAmount: z.number().min(0).optional(),
    ungroupedOnly: z.boolean().default(false),
  }).strict(),
  get_reconciliation_gift: z.object({ giftId: id }).strict(),
  propose_reconciliation_fixes: z.object({ actions: fixActions }).strict(),
  apply_reconciliation_fixes: z.object({ actions: fixActions, fingerprint: z.string().regex(/^[0-9a-f]{32}$/) }).strict(),
  undo_reconciliation_fixes: z.object({ changeSetId: z.string().regex(/^rcs_[A-Za-z0-9_-]{5,40}$/) }).strict(),
  list_qbo_todos: z.object({ ...page, includeClosed: z.boolean().default(false) }).strict(),
  close_qbo_todo: z.object({
    todoId: id,
    outcome: z.enum(["entered", "dismissed"]),
    note: z.string().trim().min(1).max(2_000),
  }).strict(),
};
export type ChiefReconciliationName = keyof typeof chiefReconciliationSchemas;

const descriptions: Record<ChiefReconciliationName, string> = {
  reconciliation_status:
    "Counts and bank totals of reconciliation groups by derived status (balanced, money_no_gift, not_booked, no_money, out_of_balance, not_fundraising, off_books) and by flag (not_booked, coding_mismatch, needs_review). Same numbers as the app's status report. Optional date range.",
  list_reconciliation_gaps:
    "Paged list of reconciliation groups that need work, with bank/QuickBooks/gift/fee totals and the gap. Default excludes balanced, not_fundraising and off_books. Ungrouped records appear as implicit single-record groups (ids starting implicit:).",
  get_reconciliation_group:
    "One reconciliation group in full: members with source facts (bank line, QuickBooks record, Stripe payout/charges, gifts with anonymous donors masked), adjustments, review items, open QuickBooks to-dos, derived totals and status, and its change history. Look up by groupId or by a member record.",
  search_reconciliation_matches:
    "Investigate a gap before proposing anything new: finds existing records that would explain it, as whole groups. Exact same-amount matches, 2-3 records that add up (a gift split across deposits), and larger deposits the money may be buried in. Each candidate shows the status the merged group would have. Read-only.",
  list_reconciliation_gifts:
    "Gifts and payments (grants) with donor names masked for anonymous donors you can't see, amount, date and current reconciliation group. Filter by donor text, dates, amounts, or only gifts not yet in a group.",
  get_reconciliation_gift:
    "One gift with its allocations, payment units (Stripe charge, QuickBooks record, Donorbox donation links) and its reconciliation group.",
  propose_reconciliation_fixes:
    "Preview a list of fixes without writing anything: create_group, add_member (moveFromCurrentGroup to move a record), remove_member, merge_groups, add_adjustment (processor_fee, portal_fee, not_fundraising_portion, other; manual needs a note), archive_adjustment, set_not_fundraising, set_group_note, resolve_review, create_qbo_todo, and create_gift. create_gift makes a CRM gift for money already in the group (a bank deposit or Stripe payout/charge): it needs exactly one donor, the amount, and allocations that add up to it, or an opportunityId/expectedPaymentId whose pledge allocations it copies; an open opportunity also needs opportunityTransition (gift or pledge). It is refused with no money record in the group or when gifts less fees would exceed the money. Nothing ever creates bank, QuickBooks, Stripe or Donorbox records. Returns before/after status for every affected group, warnings, and a fingerprint for apply. Use new:<ref> to refer to a group created earlier in the same list. Investigate with search_reconciliation_matches first.",
  apply_reconciliation_fixes:
    "Apply exactly the actions you previewed, with the preview's fingerprint, in one transaction. Refuses if anything changed since the preview. Changes stay inside the CRM; when a fix implies QuickBooks should change, add a create_qbo_todo for Finance. Returns a changeSetId for undo. Never writes to QuickBooks itself.",
  undo_reconciliation_fixes:
    "Reverse an applied change set by changeSetId, if nothing in it was changed again since. Gifts it created are archived and any opportunity it moved is restored.",
  list_qbo_todos:
    "QuickBooks to-do items for Finance: what to enter or correct in QuickBooks, with the group's current status. Open items by default.",
  close_qbo_todo:
    "Finance/admin only: close a QuickBooks to-do as entered (note the QuickBooks reference) or dismissed (note why).",
};

const readOnly = new Set<ChiefReconciliationName>([
  "reconciliation_status", "list_reconciliation_gaps", "get_reconciliation_group", "search_reconciliation_matches",
  "list_reconciliation_gifts", "get_reconciliation_gift", "propose_reconciliation_fixes", "list_qbo_todos",
]);

export const CHIEF_RECONCILIATION_TOOLS = (Object.keys(chiefReconciliationSchemas) as ChiefReconciliationName[]).map((name) => ({
  name,
  description: descriptions[name],
  inputSchema: inputSchema(chiefReconciliationSchemas[name]),
  annotations: {
    readOnlyHint: readOnly.has(name),
    destructiveHint: false,
    idempotentHint: readOnly.has(name),
    openWorldHint: false,
  },
}));

const DEFAULT_GAP_STATUSES = new Set(["money_no_gift", "not_booked", "no_money", "out_of_balance"]);

function dateRange(group: MatchGroup) {
  const dates = group.members.map((m) => m.occurredOn).filter((d): d is string => !!d).sort();
  return { dateFrom: dates[0] ?? null, dateTo: dates[dates.length - 1] ?? null };
}

function gapRow(group: MatchGroup) {
  return {
    groupId: group.id,
    implicit: !group.explicit,
    status: group.derived.status,
    flags: group.derived.flags,
    ...dateRange(group),
    bankTotal: group.totals.bankTotal,
    quickbooksTotal: group.totals.quickbooksTotal,
    giftTotal: group.totals.giftTotal,
    fees: group.totals.feeAdjustments,
    explainedBankPortions: group.totals.explainedBankPortions ?? 0,
    gap: group.derived.bankDifference,
    memberCount: group.members.length,
    description: group.members.slice(0, 3).map((m) => `${m.sourceType} ${m.amount.toFixed(2)} ${m.occurredOn ?? ""} ${m.label ?? ""}`.trim()).join("; "),
  };
}

function findGroup(groups: MatchGroup[], args: { groupId?: string; sourceType?: MemberSource; sourceId?: string }) {
  const group = args.groupId
    ? groups.find((g) => g.id === args.groupId)
    : groups.find((g) => g.members.some((m) => m.sourceType === args.sourceType && m.sourceId === args.sourceId));
  if (!group) throw new ActivityMutationError(404, "Reconciliation group or record not found.");
  return group;
}

function requestFor(principal: ChiefViewer) {
  const req = {} as Request;
  setAppUser(req, principal as Parameters<typeof setAppUser>[1]);
  return req;
}

export async function callChiefReconciliation(name: ChiefReconciliationName, raw: unknown, principal?: ChiefViewer) {
  // Reconciliation is only offered with per-person sign-in, never as the shared token.
  if (!principal) throw new ActivityMutationError(403, "Reconciliation tools need per-person CRM sign-in.");
  const viewer = { id: principal.id, role: principal.role };
  const requireActive = (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => requireActiveChiefMcpPrincipal(tx, principal.id);

  switch (name) {
    case "reconciliation_status": {
      const a = chiefReconciliationSchemas.reconciliation_status.parse(raw);
      const groups = await loadGroups({ viewer, from: a.from, to: a.to });
      const statuses: Record<string, { count: number; bankTotal: number }> = {};
      const flags: Record<string, number> = {};
      for (const group of groups) {
        const current = statuses[group.derived.status] ?? { count: 0, bankTotal: 0 };
        current.count += 1;
        current.bankTotal = Math.round((current.bankTotal + group.totals.bankTotal) * 100) / 100;
        statuses[group.derived.status] = current;
        for (const flag of group.derived.flags) flags[flag] = (flags[flag] ?? 0) + 1;
      }
      const [todos] = (await db.execute<{ n: string }>(sql`SELECT count(*)::text AS n FROM qbo_todo_items WHERE dismissed_at IS NULL`)).rows;
      return { totalGroups: groups.length, statuses, flags, openQboTodos: Number(todos?.n ?? 0), from: a.from ?? null, to: a.to ?? null };
    }
    case "list_reconciliation_gaps": {
      const a = chiefReconciliationSchemas.list_reconciliation_gaps.parse(raw);
      const wanted = a.statuses?.length ? new Set<string>(a.statuses) : DEFAULT_GAP_STATUSES;
      const q = a.query?.toLowerCase();
      const rows = (await loadGroups({ viewer, from: a.from, to: a.to }))
        .filter((g) => wanted.has(g.derived.status) || g.derived.flags.some((f) => wanted.has(f)))
        .filter((g) => a.minGap === undefined || Math.abs(g.derived.bankDifference) >= a.minGap)
        .filter((g) => a.maxGap === undefined || Math.abs(g.derived.bankDifference) <= a.maxGap)
        .filter((g) => !a.sourceType || g.members.some((m) => m.sourceType === a.sourceType))
        .filter((g) => !q || g.members.some((m) => `${m.label ?? ""} ${m.sourceId} ${m.amount.toFixed(2)}`.toLowerCase().includes(q)))
        .map(gapRow)
        .sort((x, y) => a.sort === "gap_desc"
          ? Math.abs(y.gap) - Math.abs(x.gap)
          : a.sort === "date_asc"
            ? (x.dateFrom ?? "").localeCompare(y.dateFrom ?? "")
            : (y.dateTo ?? "").localeCompare(x.dateTo ?? ""));
      return { rows: rows.slice(a.offset, a.offset + a.limit), total: rows.length, limit: a.limit, offset: a.offset,
        nextOffset: rows.length > a.offset + a.limit ? a.offset + a.limit : null };
    }
    case "get_reconciliation_group": {
      const a = chiefReconciliationSchemas.get_reconciliation_group.parse(raw);
      const group = findGroup(await loadGroups({ viewer }), a);
      const history = group.explicit
        ? (await db.execute(sql`SELECT a.created_at::text, a.action, a.summary, a.metadata->>'changeSetId' AS change_set_id,
              COALESCE(u.display_name, u.email) AS actor
            FROM audit_log a LEFT JOIN users u ON u.id = a.actor_user_id
            WHERE a.entity_type = 'reconciliation_group' AND a.entity_id = ${group.id}
            ORDER BY a.created_at DESC LIMIT 50`)).rows
        : [];
      return { ...(await groupDetails(group, viewer)), history };
    }
    case "search_reconciliation_matches": {
      const a = chiefReconciliationSchemas.search_reconciliation_matches.parse(raw);
      const groups = await loadGroups({ viewer });
      const target = findGroup(groups, a);
      const result = searchForMatch(target, groups, {
        windowDays: a.windowDays, maxRecords: a.maxRecords, limit: a.limit, query: a.query,
        amount: a.amount ?? null, side: a.side ?? null,
      });
      return { group: gapRow(target), ...result };
    }
    case "list_reconciliation_gifts": {
      const a = chiefReconciliationSchemas.list_reconciliation_gifts.parse(raw);
      const donorName = maskDonorNameByIdsSql(
        sql`COALESCE(o.name, concat_ws(' ', pe.first_name, pe.last_name), h.name)`,
        sql`g.organization_id`, sql`g.individual_giver_person_id`, viewer);
      const giftName = maskDonorNameByIdsSql(sql`g.name`, sql`g.organization_id`, sql`g.individual_giver_person_id`, viewer);
      const rows = (await db.execute<Record<string, unknown>>(sql`
        SELECT * FROM (
          SELECT g.id, ${giftName} AS name, ${donorName} AS donor_name, g.amount::text AS amount,
                 g.date_received::text AS date_received, m.group_id
          FROM gifts_and_payments g
          LEFT JOIN organizations o ON o.id = g.organization_id
          LEFT JOIN people pe ON pe.id = g.individual_giver_person_id
          LEFT JOIN households h ON h.id = g.household_id
          LEFT JOIN reconciliation_group_members m
            ON m.source_type = 'gift' AND m.source_id = g.id AND m.archived_at IS NULL
          WHERE g.archived_at IS NULL AND g.loan_or_grant = 'grant'
            AND (${a.from ?? null}::date IS NULL OR g.date_received >= ${a.from ?? null}::date)
            AND (${a.to ?? null}::date IS NULL OR g.date_received <= ${a.to ?? null}::date)
            AND (${a.minAmount ?? null}::numeric IS NULL OR g.amount >= ${a.minAmount ?? null}::numeric)
            AND (${a.maxAmount ?? null}::numeric IS NULL OR g.amount <= ${a.maxAmount ?? null}::numeric)
        ) x
        WHERE (${a.donor ?? null}::text IS NULL OR x.donor_name ILIKE ${`%${a.donor ?? ""}%`} OR x.name ILIKE ${`%${a.donor ?? ""}%`})
          AND (NOT ${a.ungroupedOnly} OR x.group_id IS NULL)
        ORDER BY x.date_received DESC NULLS LAST, x.id
        LIMIT ${a.limit + 1} OFFSET ${a.offset}
      `)).rows;
      return { rows: rows.slice(0, a.limit), limit: a.limit, offset: a.offset,
        nextOffset: rows.length > a.limit ? a.offset + a.limit : null };
    }
    case "get_reconciliation_gift": {
      const { giftId } = chiefReconciliationSchemas.get_reconciliation_gift.parse(raw);
      const donorName = maskDonorNameByIdsSql(
        sql`COALESCE(o.name, concat_ws(' ', pe.first_name, pe.last_name), h.name)`,
        sql`g.organization_id`, sql`g.individual_giver_person_id`, viewer);
      const giftName = maskDonorNameByIdsSql(sql`g.name`, sql`g.organization_id`, sql`g.individual_giver_person_id`, viewer);
      const [gift] = (await db.execute<Record<string, unknown>>(sql`
        SELECT g.id, ${giftName} AS name, ${donorName} AS donor_name, g.amount::text AS amount,
               g.date_received::text AS date_received, g.loan_or_grant::text AS loan_or_grant,
               COALESCE((SELECT json_agg(json_build_object('id', ga.id, 'amount', ga.sub_amount, 'entityId', ga.entity_id))
                 FROM gift_allocations ga WHERE ga.gift_id = g.id), '[]'::json) AS allocations,
               COALESCE((SELECT json_agg(json_build_object('id', pu.id, 'stripeChargeId', pu.stripe_charge_id,
                   'quickbooksRecordId', pu.source_staged_payment_id, 'donorboxDonationId', pu.donorbox_donation_id,
                   'grossAmount', pu.gross_amount, 'feeAmount', pu.fee_amount, 'netAmount', pu.net_amount))
                 FROM payment_units pu WHERE pu.gift_id = g.id), '[]'::json) AS payment_units,
               (SELECT m.group_id FROM reconciliation_group_members m
                 WHERE m.source_type = 'gift' AND m.source_id = g.id AND m.archived_at IS NULL LIMIT 1) AS group_id
        FROM gifts_and_payments g
        LEFT JOIN organizations o ON o.id = g.organization_id
        LEFT JOIN people pe ON pe.id = g.individual_giver_person_id
        LEFT JOIN households h ON h.id = g.household_id
        WHERE g.id = ${giftId} AND g.archived_at IS NULL
      `)).rows;
      if (!gift) throw new ActivityMutationError(404, "Gift not found.");
      return { ...gift, reconciliationGroupId: gift.group_id ?? `implicit:gift:${giftId}` };
    }
    case "propose_reconciliation_fixes": {
      const { actions } = chiefReconciliationSchemas.propose_reconciliation_fixes.parse(raw);
      return previewFixes(actions, viewer);
    }
    case "apply_reconciliation_fixes": {
      const { actions, fingerprint } = chiefReconciliationSchemas.apply_reconciliation_fixes.parse(raw);
      return applyFixes(actions, fingerprint, viewer, requestFor(principal), requireActive);
    }
    case "undo_reconciliation_fixes": {
      const { changeSetId } = chiefReconciliationSchemas.undo_reconciliation_fixes.parse(raw);
      return undoFixes(changeSetId, viewer, requestFor(principal), requireActive);
    }
    case "list_qbo_todos": {
      const a = chiefReconciliationSchemas.list_qbo_todos.parse(raw);
      const todos = (await db.execute<{ id: string; group_id: string; kind: string; instructions: unknown; created_at: string;
        dismissed_at: string | null; dismiss_reason: string | null }>(sql`
        SELECT id, group_id, kind::text, instructions, created_at::text, dismissed_at::text, dismiss_reason
        FROM qbo_todo_items
        WHERE ${a.includeClosed} OR dismissed_at IS NULL
        ORDER BY created_at ASC
        LIMIT ${a.limit + 1} OFFSET ${a.offset}`)).rows;
      const groupIds = new Set(todos.map((t) => t.group_id));
      const groups = new Map((await loadGroups({ viewer })).filter((g) => groupIds.has(g.id)).map((g) => [g.id, g]));
      return {
        rows: todos.slice(0, a.limit).map((todo) => {
          const group = groups.get(todo.group_id);
          return { ...todo, group: group ? gapRow(group) : null, stillNeeded: group ? isQboTodoOpen(group.derived) : false };
        }),
        limit: a.limit, offset: a.offset, nextOffset: todos.length > a.limit ? a.offset + a.limit : null,
      };
    }
    case "close_qbo_todo": {
      const a = chiefReconciliationSchemas.close_qbo_todo.parse(raw);
      const req = requestFor(principal);
      return db.transaction(async (tx) => {
        const active = await requireActive(tx);
        if (!canManageAccounting(active.role)) {
          throw new ActivityMutationError(403, "Only finance-team members (or admins) can close QuickBooks to-dos.", "finance_role_required");
        }
        const reason = `${a.outcome === "entered" ? "Entered in QuickBooks" : "Dismissed"}: ${a.note}`;
        const [row] = (await tx.execute<{ id: string; group_id: string }>(sql`
          UPDATE qbo_todo_items SET dismissed_at = now(), dismissed_by_user_id = ${principal.id}, dismiss_reason = ${reason}
          WHERE id = ${a.todoId} AND dismissed_at IS NULL RETURNING id, group_id`)).rows;
        if (!row) throw new ActivityMutationError(404, "Open QuickBooks to-do not found.");
        await recordAudit(tx, req, {
          action: "update", entityType: "reconciliation_group", entityId: row.group_id,
          summary: `QuickBooks to-do ${row.id} closed through the CRM connector`,
          metadata: { source: "chief-of-staff", tool: "close_qbo_todo", todoId: row.id, outcome: a.outcome, note: a.note },
        });
        return { todoId: row.id, groupId: row.group_id, outcome: a.outcome, reason };
      });
    }
  }
}

