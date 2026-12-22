import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { giftAllocations } from "@workspace/db/schema";
import { and, count, desc, eq, type SQL } from "drizzle-orm";
import {
  ListGiftAllocationsQueryParams,
  CreateGiftAllocationBody,
  UpdateGiftAllocationBody,
} from "@workspace/api-zod";
import { requireAuth } from "../middlewares/requireAuth";
import { asyncHandler, newId, notFound, parseOrBadRequest, parsePagination, paramId } from "../lib/helpers";
import { resolveGiftAllocationFreeze, respondFrozen } from "../lib/freezeGuard";
import { giftAllocationCodingPreview } from "../lib/revenueCoding";
import { diffChanges, recordAudit } from "../lib/audit";
import { activityCommandResponse } from "../lib/chiefCommand";
import { assertNewExpenseAmount } from "../lib/newExpenseAmount";

const router: IRouter = Router();
router.use(requireAuth);

router.get(
  "/gift-allocations",
  asyncHandler(async (req, res) => {
    const q = parseOrBadRequest(ListGiftAllocationsQueryParams, req.query, res);
    if (!q) return;
    const { limit, page, offset } = parsePagination(q);
    const filters: SQL[] = [];
    if (q.giftId) filters.push(eq(giftAllocations.giftId, q.giftId));
    const where = filters.length ? and(...filters) : undefined;
    const [rows, [{ value: total } = { value: 0 }]] = await Promise.all([
      db.select().from(giftAllocations).where(where).orderBy(desc(giftAllocations.createdAt)).limit(limit).offset(offset),
      db.select({ value: count() }).from(giftAllocations).where(where),
    ]);
    res.json({ data: rows, pagination: { page, limit, total: Number(total) } });
  }),
);

router.post(
  "/gift-allocations",
  asyncHandler((req, res) => activityCommandResponse(res, async () => {
    const body = parseOrBadRequest(CreateGiftAllocationBody, req.body, res);
    if (!body) return;
    assertNewExpenseAmount(body);
    // Freeze guard: gated by the parent gift's governing FY.
    const freeze = await resolveGiftAllocationFreeze(body.giftId);
    if (freeze.frozen) return respondFrozen(res, freeze);
    const row = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(giftAllocations)
        .values({
          id: newId(),
          ...body,
        })
        .returning();
      await recordAudit(tx, req, {
        action: "create",
        entityType: "gift_allocation",
        entityId: created.id,
        summary: "Created gift allocation",
        changes: diffChanges(undefined, created, Object.keys(created)),
        metadata: { source: "ui" },
      });
      return created;
    });
    res.status(201).json(row);
  })),
);

router.patch(
  "/gift-allocations/:id",
  asyncHandler((req, res) => activityCommandResponse(res, async () => {
    const body = parseOrBadRequest(UpdateGiftAllocationBody, req.body, res);
    if (!body) return;
    const id = paramId(req);
    const [existing] = await db.select().from(giftAllocations).where(eq(giftAllocations.id, id));
    if (!existing) return notFound(res, "allocation");
    assertNewExpenseAmount({ ...existing, ...body });
    // Freeze guard: block if the current OR (when re-pointed) the target gift's
    // governing FY is audit-closed.
    const freeze = await resolveGiftAllocationFreeze(existing.giftId);
    if (freeze.frozen) return respondFrozen(res, freeze);
    const targetGiftId = (body as { giftId?: string }).giftId;
    if (targetGiftId && targetGiftId !== existing.giftId) {
      const targetFreeze = await resolveGiftAllocationFreeze(targetGiftId);
      if (targetFreeze.frozen) return respondFrozen(res, targetFreeze);
    }
    const row = await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(giftAllocations)
        .set({
          ...body,
          updatedAt: new Date(),
        })
        .where(eq(giftAllocations.id, id))
        .returning();
      await recordAudit(tx, req, {
        action: "update",
        entityType: "gift_allocation",
        entityId: updated.id,
        summary: "Updated gift allocation",
        changes: diffChanges(existing, updated, Object.keys(body)),
        metadata: { source: "ui" },
      });
      return updated;
    });
    if (!row) return notFound(res, "allocation");
    res.json(row);
  })),
);

// On-demand revenue-coding preview (not persisted on the allocation). The
// authoritative coding lives on the QuickBooks payment record; this surfaces a
// live "coding instructions" preview derived from the allocation's scope.
router.get(
  "/gift-allocations/:id/coding-preview",
  asyncHandler(async (req, res) => {
    const preview = await giftAllocationCodingPreview(paramId(req));
    if (!preview) return notFound(res, "allocation");
    res.json(preview);
  }),
);

router.delete(
  "/gift-allocations/:id",
  asyncHandler(async (req, res) => {
    const id = paramId(req);
    const [existing] = await db.select().from(giftAllocations).where(eq(giftAllocations.id, id));
    if (existing) {
      // Freeze guard: gated by the parent gift's governing FY.
      const freeze = await resolveGiftAllocationFreeze(existing.giftId);
      if (freeze.frozen) return respondFrozen(res, freeze);
    }
    await db.transaction(async (tx) => {
      const [before] = await tx.select().from(giftAllocations).where(eq(giftAllocations.id, id)).for("update");
      if (!before) return;
      await tx.delete(giftAllocations).where(eq(giftAllocations.id, id));
      await recordAudit(tx, req, {
        action: "delete",
        entityType: "gift_allocation",
        entityId: id,
        summary: "Deleted gift allocation",
        changes: diffChanges(before, undefined, Object.keys(before)),
        metadata: { source: "ui" },
      });
    });
    res.status(204).end();
  }),
);

export default router;
