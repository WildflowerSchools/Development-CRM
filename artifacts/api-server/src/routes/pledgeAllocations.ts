import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import {
  fiscalYears,
  pledgeAllocations,
  pledgeExpectedPayments,
} from "@workspace/db/schema";
import { and, asc, count, desc, eq, inArray, type SQL } from "drizzle-orm";
import {
  ListPledgeAllocationsQueryParams,
  CreatePledgeAllocationBody,
  ApplyPledgeAllocationToScheduleBody,
  UpdatePledgeAllocationBody,
  ReplacePledgeAllocationsBody,
} from "@workspace/api-zod";
import { requireAuth } from "../middlewares/requireAuth";
import {
  asyncHandler,
  newId,
  notFound,
  parseOrBadRequest,
  parsePagination,
  paramId,
} from "../lib/helpers";
import {
  resolvePledgeAllocationFreeze,
  respondFrozen,
} from "../lib/freezeGuard";
import { pledgeAllocationCodingPreview } from "../lib/revenueCoding";
import { applyDerivedOppFields } from "../lib/pledgeStage";
import { assertNewExpenseAmount } from "../lib/newExpenseAmount";
import { fiscalYearSlugForDate } from "../lib/giftAllocationSeed";
import { applyActiveGrantTermsToAllocations } from "../lib/grantTerms";
import { activityCommandResponse, type ChiefCommand } from "../lib/chiefCommand";
import { diffChanges, recordAudit } from "../lib/audit";
import { ActivityMutationError, requireMutationActor } from "../lib/activityMutations";
import { assertFinalizedPledgePlanInTransaction } from "./opportunityCommitments";

const router: IRouter = Router();
router.use(requireAuth);

router.get(
  "/pledge-allocations",
  asyncHandler(async (req, res) => {
    const q = parseOrBadRequest(
      ListPledgeAllocationsQueryParams,
      req.query,
      res,
    );
    if (!q) return;
    const { limit, page, offset } = parsePagination(q);
    const filters: SQL[] = [];
    if (q.pledgeOrOpportunityId)
      filters.push(
        eq(pledgeAllocations.pledgeOrOpportunityId, q.pledgeOrOpportunityId),
      );
    const where = filters.length ? and(...filters) : undefined;
    const [rows, [{ value: total } = { value: 0 }]] = await Promise.all([
      db
        .select()
        .from(pledgeAllocations)
        .where(where)
        .orderBy(desc(pledgeAllocations.createdAt))
        .limit(limit)
        .offset(offset),
      db.select({ value: count() }).from(pledgeAllocations).where(where),
    ]);
    res.json({ data: rows, pagination: { page, limit, total: Number(total) } });
  }),
);

export const createPledgeAllocationCommand: ChiefCommand = async (req, res, origin) => {
    const body = parseOrBadRequest(CreatePledgeAllocationBody, req.body, res);
    if (!body) return;
    assertNewExpenseAmount(body);
    // Freeze guard: gated by the parent pledge's governing FY.
    const freeze = await resolvePledgeAllocationFreeze(
      body.pledgeOrOpportunityId,
    );
    if (freeze.frozen) return respondFrozen(res, freeze);
    // A concrete school recipient implies the funds flow directly to a school.
    const directToSchool = body.schoolRecipientId ? true : body.directToSchool;
    const row = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(pledgeAllocations)
        .values({
          id: newId(),
          ...body,
          directToSchool,
        })
        .returning();
      if (!created) return created;
      const parentId =
        created.pledgeOrOpportunityId ?? body.pledgeOrOpportunityId;
      if (parentId) {
        await applyActiveGrantTermsToAllocations(tx, parentId, [created.id]);
        await assertFinalizedPledgePlanInTransaction(tx, parentId);
      }
       const row = await tx
        .select()
        .from(pledgeAllocations)
        .where(eq(pledgeAllocations.id, created.id))
        .then((rows) => rows[0]);
       if (row) {
         await recordAudit(tx, req, {
           action: "create",
           entityType: "pledge_allocation",
           entityId: row.id,
           summary: "Created pledge allocation",
           changes: diffChanges(undefined, row, Object.keys(row)),
           metadata: {
             source: origin,
             tool: origin === "chief-of-staff" ? "create_pledge_allocation" : null,
           },
         });
       }
       return row;
    });
    // Conditions now live on the allocation; recompute the header conditional
    // rollup + win-probability for the parent opportunity/pledge.
    await applyDerivedOppFields(row?.pledgeOrOpportunityId);
    res.status(201).json(row);
};

router.post(
  "/pledge-allocations",
  asyncHandler((req, res) => activityCommandResponse(res, () => createPledgeAllocationCommand(req, res, "ui"))),
);

// Cross-apply one allocation template across the pledge's entire installment
// schedule: one allocation row per pledge_expected_payments row, grantYear
// derived SERVER-SIDE from each payment's expectedDate (never caller-set).
// All-or-nothing: a single transaction inserts every row or none.
// NOTE: must be registered BEFORE the /pledge-allocations/:id routes.
router.post(
  "/pledge-allocations/apply-to-schedule",
  asyncHandler((req, res) => activityCommandResponse(res, async () => {
    const body = parseOrBadRequest(
      ApplyPledgeAllocationToScheduleBody,
      req.body,
      res,
    );
    if (!body) return;
    assertNewExpenseAmount(body);
    const { pledgeOrOpportunityId, ...template } = body;
    // Freeze guard: gated by the parent pledge's governing FY.
    const freeze = await resolvePledgeAllocationFreeze(pledgeOrOpportunityId);
    if (freeze.frozen) return respondFrozen(res, freeze);
    const schedule = await db
      .select()
      .from(pledgeExpectedPayments)
      .where(
        eq(pledgeExpectedPayments.pledgeOrOpportunityId, pledgeOrOpportunityId),
      )
      .orderBy(asc(pledgeExpectedPayments.expectedDate));
    if (schedule.length === 0) {
      return res.status(400).json({
        error:
          "This pledge has no scheduled payments to apply the allocation to.",
      });
    }
    // grant_year is a RESTRICT FK to fiscal_years — only stamp slugs whose row
    // actually exists (mirrors giftAllocationSeed); missing FYs stay null for
    // the fundraiser to fill in later rather than aborting the whole insert.
    const wantedSlugs = [
      ...new Set(
        schedule
          .map((p) => fiscalYearSlugForDate(p.expectedDate))
          .filter((s): s is string => !!s),
      ),
    ];
    const existingFyRows = wantedSlugs.length
      ? await db
          .select({ id: fiscalYears.id })
          .from(fiscalYears)
          .where(inArray(fiscalYears.id, wantedSlugs))
      : [];
    const knownFy = new Set(existingFyRows.map((r) => r.id));
    // A concrete school recipient implies the funds flow directly to a school.
    const directToSchool = template.schoolRecipientId
      ? true
      : template.directToSchool;
    const allocationRows = schedule.map((payment) => {
      const slug = fiscalYearSlugForDate(payment.expectedDate);
      return {
        id: newId(),
        ...template,
        pledgeOrOpportunityId,
        directToSchool,
        grantYear: slug && knownFy.has(slug) ? slug : null,
      };
    });
    const created = await db.transaction(async (tx) => {
      const inserted = await tx
        .insert(pledgeAllocations)
        .values(allocationRows)
        .returning();
      await applyActiveGrantTermsToAllocations(
        tx,
        pledgeOrOpportunityId,
        inserted.map((row) => row.id),
      );
      const refreshed = await tx
        .select()
        .from(pledgeAllocations)
        .where(
          inArray(
            pledgeAllocations.id,
            inserted.map((row) => row.id),
          ),
        );
      const refreshedById = new Map(refreshed.map((row) => [row.id, row]));
      const createdRows = inserted.map((row) => refreshedById.get(row.id) ?? row);
      for (const row of createdRows) {
        await recordAudit(tx, req, {
          action: "create",
          entityType: "pledge_allocation",
          entityId: row.id,
          summary: "Created pledge allocation from schedule",
          changes: diffChanges(undefined, row, Object.keys(row)),
          metadata: { source: "ui" },
        });
      }
      return createdRows;
    });
    // Conditions live on the allocations; recompute the header conditional
    // rollup + win-probability for the parent opportunity/pledge.
    await applyDerivedOppFields(pledgeOrOpportunityId);
    res.status(201).json({ createdCount: created.length, data: created });
  })),
);

export const replacePledgeAllocationsCommand: ChiefCommand = async (req, res, origin) => {
  const body = parseOrBadRequest(ReplacePledgeAllocationsBody, req.body, res);
  if (!body) return;
  body.allocations.forEach(assertNewExpenseAmount);
  const freeze = await resolvePledgeAllocationFreeze(body.pledgeOrOpportunityId);
  if (freeze.frozen) return respondFrozen(res, freeze);
  const rows = await db.transaction(async (tx) => {
    await requireMutationActor(tx, req, origin);
    const before = await tx.select().from(pledgeAllocations)
      .where(eq(pledgeAllocations.pledgeOrOpportunityId, body.pledgeOrOpportunityId)).for("update");
    await tx.delete(pledgeAllocations)
      .where(eq(pledgeAllocations.pledgeOrOpportunityId, body.pledgeOrOpportunityId));
    const inserted = body.allocations.length
      ? await tx.insert(pledgeAllocations).values(body.allocations.map(({ pledgeOrOpportunityId: _ignored, ...allocation }) => ({
          id: newId(), ...allocation, pledgeOrOpportunityId: body.pledgeOrOpportunityId,
          directToSchool: allocation.schoolRecipientId ? true : allocation.directToSchool,
        }))).returning()
      : [];
    await assertFinalizedPledgePlanInTransaction(tx, body.pledgeOrOpportunityId);
    await recordAudit(tx, req, {
      action: "update", entityType: "pledge_allocation_plan", entityId: body.pledgeOrOpportunityId,
      summary: "Replaced pledge allocations",
      changes: diffChanges({ rows: before }, { rows: inserted }, ["rows"]),
      metadata: { source: origin, tool: origin === "chief-of-staff" ? "replace_pledge_allocations" : null },
    });
    return inserted;
  });
  await applyDerivedOppFields(body.pledgeOrOpportunityId);
  res.json(rows);
};

router.post(
  "/pledge-allocations/replace",
  asyncHandler((req, res) => activityCommandResponse(res, () => replacePledgeAllocationsCommand(req, res, "ui"))),
);

export const updatePledgeAllocationCommand: ChiefCommand = async (req, res, origin) => {
    const body = parseOrBadRequest(UpdatePledgeAllocationBody, req.body, res);
    if (!body) return;
    const id = paramId(req);
    const [existing] = await db
      .select()
      .from(pledgeAllocations)
      .where(eq(pledgeAllocations.id, id));
    if (!existing) return notFound(res, "allocation");
    assertNewExpenseAmount({ ...existing, ...body });
    // Freeze guard: block if the current OR (when re-pointed) the target pledge's
    // governing FY is audit-closed.
    const freeze = await resolvePledgeAllocationFreeze(
      existing.pledgeOrOpportunityId,
    );
    if (freeze.frozen) return respondFrozen(res, freeze);
    const targetParent = (body as { pledgeOrOpportunityId?: string })
      .pledgeOrOpportunityId;
    if (targetParent !== undefined && targetParent !== existing.pledgeOrOpportunityId) {
      throw new ActivityMutationError(
        400,
        "An allocation cannot be moved to a different pledge or opportunity.",
        "pledge_parent_not_editable",
      );
    }
    // Keep schoolRecipientId <-> directToSchool coherent: a concrete school
    // implies direct-to-school; explicitly unchecking direct-to-school clears
    // the school link. Only the keys the caller actually touched are overridden.
    const schoolCoherence: Partial<typeof pledgeAllocations.$inferInsert> = {};
    if (body.schoolRecipientId) {
      schoolCoherence.schoolRecipientId = body.schoolRecipientId;
      schoolCoherence.directToSchool = true;
    } else if (body.directToSchool === false) {
      schoolCoherence.schoolRecipientId = null;
      schoolCoherence.directToSchool = false;
    }
    const row = await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(pledgeAllocations)
        .set({
          ...body,
          ...schoolCoherence,
          updatedAt: new Date(),
        })
        .where(eq(pledgeAllocations.id, id))
        .returning();
      if (updated) {
        const pledgeId = updated.pledgeOrOpportunityId ?? existing.pledgeOrOpportunityId;
        if (pledgeId) await assertFinalizedPledgePlanInTransaction(tx, pledgeId);
        await recordAudit(tx, req, {
          action: "update",
          entityType: "pledge_allocation",
          entityId: updated.id,
          summary: "Updated pledge allocation",
          changes: diffChanges(existing, updated, [...Object.keys(body), ...Object.keys(schoolCoherence)]),
          metadata: {
            source: origin,
            tool: origin === "chief-of-staff" ? "update_pledge_allocation" : null,
          },
        });
      }
      return updated;
    });
    if (!row) return notFound(res, "allocation");
    // Conditions live on the allocation; a conditional change re-derives the
    // header rollup + win-probability. Re-point covers both the old and new
    // parent when the allocation was moved between opportunities.
    await applyDerivedOppFields(existing.pledgeOrOpportunityId);
    if (row.pledgeOrOpportunityId !== existing.pledgeOrOpportunityId) {
      await applyDerivedOppFields(row.pledgeOrOpportunityId);
    }
    res.json(row);
};

router.patch(
  "/pledge-allocations/:id",
  asyncHandler((req, res) => activityCommandResponse(res, () => updatePledgeAllocationCommand(req, res, "ui"))),
);

// On-demand revenue-coding preview (not persisted on the allocation).
router.get(
  "/pledge-allocations/:id/coding-preview",
  asyncHandler(async (req, res) => {
    const preview = await pledgeAllocationCodingPreview(paramId(req));
    if (!preview) return notFound(res, "allocation");
    res.json(preview);
  }),
);

router.delete(
  "/pledge-allocations/:id",
  asyncHandler(async (req, res) => activityCommandResponse(res, async () => {
    const id = paramId(req);
    const [existing] = await db
      .select()
      .from(pledgeAllocations)
      .where(eq(pledgeAllocations.id, id));
    if (existing) {
      // Freeze guard: gated by the parent pledge's governing FY.
      const freeze = await resolvePledgeAllocationFreeze(
        existing.pledgeOrOpportunityId,
      );
      if (freeze.frozen) return respondFrozen(res, freeze);
    }
    await db.transaction(async (tx) => {
      const [before] = await tx.select().from(pledgeAllocations).where(eq(pledgeAllocations.id, id)).for("update");
      if (!before) return;
      await tx.delete(pledgeAllocations).where(eq(pledgeAllocations.id, id));
      if (before.pledgeOrOpportunityId) await assertFinalizedPledgePlanInTransaction(tx, before.pledgeOrOpportunityId);
      await recordAudit(tx, req, {
        action: "delete",
        entityType: "pledge_allocation",
        entityId: id,
        summary: "Deleted pledge allocation",
        changes: diffChanges(before, undefined, Object.keys(before)),
        metadata: { source: "ui" },
      });
    });
    // Removing an allocation can change the header conditional rollup.
    await applyDerivedOppFields(existing?.pledgeOrOpportunityId);
    res.status(204).end();
  })),
);

export default router;
