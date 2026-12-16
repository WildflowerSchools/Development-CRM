import { Router, type IRouter, type Request, type Response } from "express";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { asyncHandler } from "../../lib/helpers";
import { getAppUser } from "../../lib/appRequest";
import { requireFinance } from "../../lib/financeGuard";
import { isQboTodoOpen } from "../../lib/reconciliationMatchStatus";
import { getViewer } from "../../lib/identityVisibility";
import {
  groupDetails,
  groupSummary,
  loadGroups,
  memberSourceSet as sourceTypes,
  type MemberSource,
} from "../../lib/reconciliationMatchGroups";

const router: IRouter = Router();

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

router.get(
  "/reconciliation/match/status",
  asyncHandler(async (req, res) => {
    const groups = await loadGroups({
      viewer: getViewer(req),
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
      viewer: getViewer(req),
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

async function sendGroup(id: string, req: Request, res: Response) {
  const viewer = getViewer(req);
  const group = (await loadGroups({ viewer })).find((candidate) => candidate.id === id);
  if (!group) {
    res.status(404).json({ error: "Reconciliation match group not found." });
    return;
  }
  res.json(await groupDetails(group, viewer));
}

router.get("/reconciliation/match/groups/:id", asyncHandler(async (req, res) => {
  await sendGroup(String(req.params.id), req, res);
}));

router.get("/reconciliation/match/lookup/:sourceType/:sourceId", asyncHandler(async (req, res) => {
  const sourceType = req.params.sourceType as MemberSource;
  if (!sourceTypes.has(sourceType)) {
    res.status(400).json({ error: "Invalid reconciliation source type." });
    return;
  }
  const viewer = getViewer(req);
  const group = (await loadGroups({ viewer })).find((candidate) =>
    candidate.members.some((member) => member.sourceType === sourceType && member.sourceId === String(req.params.sourceId)),
  );
  if (!group) {
    res.status(404).json({ error: "Reconciliation source record not found." });
    return;
  }
  res.json(await groupDetails(group, viewer));
}));

router.get("/reconciliation/match/qbo-todo", asyncHandler(async (req, res) => {
  const [groups, todos] = await Promise.all([
    loadGroups({ viewer: getViewer(req) }),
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
