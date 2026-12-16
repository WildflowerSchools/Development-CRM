import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { pledgeExpectedPayments, opportunitiesAndPledges } from "@workspace/db/schema";
import { and, asc, count, eq, type SQL } from "drizzle-orm";
import {
  ListPledgeExpectedPaymentsQueryParams,
  CreatePledgeExpectedPaymentBody,
  UpdatePledgeExpectedPaymentBody,
  ReplacePledgeExpectedPaymentsBody,
} from "@workspace/api-zod";
import { requireAuth } from "../middlewares/requireAuth";
import { asyncHandler, newId, notFound, parseOrBadRequest, parsePagination, paramId } from "../lib/helpers";
import { resolvePledgeFreezeById, respondFrozen } from "../lib/freezeGuard";
import { activityCommandResponse, type ChiefCommand } from "../lib/chiefCommand";
import { diffChanges, recordAudit } from "../lib/audit";
import { ActivityMutationError, requireMutationActor } from "../lib/activityMutations";
import { assertFinalizedPledgePlanInTransaction } from "./opportunityCommitments";

// Task #788 — installment schedule (expected payments) for FIXED-COMMITMENT
// pledges. Sole authority for installment scheduling; replaces the deprecated
// pledge_allocations.expected_payment_date convention. Pure cash-timing plan:
// scope stays on pledge allocations. Freeze-guarded by the parent pledge's
// governing fiscal year, mirroring pledge-allocations.
const router: IRouter = Router();
router.use(requireAuth);

router.get(
  "/pledge-expected-payments",
  asyncHandler(async (req, res) => {
    const q = parseOrBadRequest(ListPledgeExpectedPaymentsQueryParams, req.query, res);
    if (!q) return;
    const { limit, page, offset } = parsePagination(q);
    const filters: SQL[] = [];
    if (q.pledgeOrOpportunityId) filters.push(eq(pledgeExpectedPayments.pledgeOrOpportunityId, q.pledgeOrOpportunityId));
    const where = filters.length ? and(...filters) : undefined;
    const [rows, [{ value: total } = { value: 0 }]] = await Promise.all([
      db
        .select()
        .from(pledgeExpectedPayments)
        .where(where)
        .orderBy(asc(pledgeExpectedPayments.expectedDate))
        .limit(limit)
        .offset(offset),
      db.select({ value: count() }).from(pledgeExpectedPayments).where(where),
    ]);
    res.json({ data: rows, pagination: { page, limit, total: Number(total) } });
  }),
);

/**
 * Add `months` to a YYYY-MM-DD date string, clamping to the last day of the
 * target month (Jan 31 + 1 month = Feb 28/29). Pure date math — no timezones.
 */
export function addMonthsClamped(isoDate: string, months: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const totalMonths = (y! * 12 + (m! - 1)) + months;
  const ty = Math.floor(totalMonths / 12);
  const tm = totalMonths % 12; // 0-based month
  const lastDay = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
  const td = Math.min(d!, lastDay);
  return `${String(ty).padStart(4, "0")}-${String(tm + 1).padStart(2, "0")}-${String(td).padStart(2, "0")}`;
}

export const createPledgeExpectedPaymentCommand: ChiefCommand = async (req, res, origin) => {
    const body = parseOrBadRequest(CreatePledgeExpectedPaymentBody, req.body, res);
    if (!body) return;
    const { repeatCount, repeatIntervalMonths, ...fields } = body;
    // repeatCount / repeatIntervalMonths must be provided together.
    if ((repeatCount == null) !== (repeatIntervalMonths == null)) {
      return res.status(400).json({
        error: "request_error",
        message:
          "repeatCount and repeatIntervalMonths must be provided together.",
      });
    }
    // The generated zod schema enforces range but not integrality
    // (orval emits number().min().max() for `type: integer`), and a
    // fractional count would silently under-generate via Array.from.
    if (
      (repeatCount != null && !Number.isInteger(repeatCount)) ||
      (repeatIntervalMonths != null && !Number.isInteger(repeatIntervalMonths))
    ) {
      return res.status(400).json({
        error: "request_error",
        message: "repeatCount and repeatIntervalMonths must be whole numbers.",
      });
    }
    const [parent] = await db
      .select({ id: opportunitiesAndPledges.id })
      .from(opportunitiesAndPledges)
      .where(eq(opportunitiesAndPledges.id, body.pledgeOrOpportunityId));
    if (!parent) return notFound(res, "opportunity");
    const freeze = await resolvePledgeFreezeById(body.pledgeOrOpportunityId);
    if (freeze.frozen) return respondFrozen(res, freeze);
    // Schedule generation: one insert statement (atomic) covering the first
    // installment plus the repeats. Amount/notes are copied onto every row;
    // dates advance by the interval with month-end clamping.
    const total = repeatCount ?? 1;
    const interval = repeatIntervalMonths ?? 0;
    const values = Array.from({ length: total }, (_, i) => ({
      id: newId(),
      ...fields,
      expectedDate:
        i === 0 ? fields.expectedDate : addMonthsClamped(fields.expectedDate, i * interval),
    }));
    const rows = await db.transaction(async (tx) => {
      const created = await tx.insert(pledgeExpectedPayments).values(values).returning();
      await assertFinalizedPledgePlanInTransaction(tx, body.pledgeOrOpportunityId);
      for (const row of created) {
        await recordAudit(tx, req, {
          action: "create",
          entityType: "pledge_expected_payment",
          entityId: row.id,
          summary: "Created pledge expected payment",
          changes: diffChanges(undefined, row, Object.keys(row)),
          metadata: {
            source: origin,
            tool: origin === "chief-of-staff" ? "create_pledge_expected_payment" : null,
          },
        });
      }
      return created;
    });
    res.status(201).json(rows[0]);
};

router.post(
  "/pledge-expected-payments",
  asyncHandler((req, res) => activityCommandResponse(res, () => createPledgeExpectedPaymentCommand(req, res, "ui"))),
);

export const replacePledgeExpectedPaymentsCommand: ChiefCommand = async (req, res, origin) => {
  const body = parseOrBadRequest(ReplacePledgeExpectedPaymentsBody, req.body, res);
  if (!body) return;
  const freeze = await resolvePledgeFreezeById(body.pledgeOrOpportunityId);
  if (freeze.frozen) return respondFrozen(res, freeze);
  const rows = await db.transaction(async (tx) => {
    await requireMutationActor(tx, req, origin);
    const before = await tx.select().from(pledgeExpectedPayments)
      .where(eq(pledgeExpectedPayments.pledgeOrOpportunityId, body.pledgeOrOpportunityId)).for("update");
    await tx.delete(pledgeExpectedPayments)
      .where(eq(pledgeExpectedPayments.pledgeOrOpportunityId, body.pledgeOrOpportunityId));
    const inserted = body.expectedPayments.length
      ? await tx.insert(pledgeExpectedPayments).values(body.expectedPayments.map(({ pledgeOrOpportunityId: _ignored, repeatCount: _repeatCount, repeatIntervalMonths: _repeatIntervalMonths, ...payment }) => ({
          id: newId(), ...payment, pledgeOrOpportunityId: body.pledgeOrOpportunityId,
        }))).returning()
      : [];
    await assertFinalizedPledgePlanInTransaction(tx, body.pledgeOrOpportunityId);
    await recordAudit(tx, req, {
      action: "update", entityType: "pledge_expected_payment_plan", entityId: body.pledgeOrOpportunityId,
      summary: "Replaced pledge expected payments",
      changes: diffChanges({ rows: before }, { rows: inserted }, ["rows"]),
      metadata: { source: origin, tool: origin === "chief-of-staff" ? "replace_pledge_expected_payments" : null },
    });
    return inserted;
  });
  res.json(rows);
};

router.post(
  "/pledge-expected-payments/replace",
  asyncHandler((req, res) => activityCommandResponse(res, () => replacePledgeExpectedPaymentsCommand(req, res, "ui"))),
);

export const updatePledgeExpectedPaymentCommand: ChiefCommand = async (req, res, origin) => {
    const body = parseOrBadRequest(UpdatePledgeExpectedPaymentBody, req.body, res);
    if (!body) return;
    const id = paramId(req);
    const [existing] = await db.select().from(pledgeExpectedPayments).where(eq(pledgeExpectedPayments.id, id));
    if (!existing) return notFound(res, "expected payment");
    const freeze = await resolvePledgeFreezeById(existing.pledgeOrOpportunityId);
    if (freeze.frozen) return respondFrozen(res, freeze);
    if (
      "pledgeOrOpportunityId" in body &&
      body.pledgeOrOpportunityId !== undefined &&
      body.pledgeOrOpportunityId !== existing.pledgeOrOpportunityId
    ) {
      throw new ActivityMutationError(400, "An expected payment cannot be moved to a different pledge.", "pledge_parent_not_editable");
    }
    const row = await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(pledgeExpectedPayments)
        .set({ ...body, updatedAt: new Date() })
        .where(eq(pledgeExpectedPayments.id, id))
        .returning();
      if (updated) {
        await assertFinalizedPledgePlanInTransaction(tx, updated.pledgeOrOpportunityId);
        await recordAudit(tx, req, {
          action: "update",
          entityType: "pledge_expected_payment",
          entityId: updated.id,
          summary: "Updated pledge expected payment",
          changes: diffChanges(existing, updated, Object.keys(body)),
          metadata: {
            source: origin,
            tool: origin === "chief-of-staff" ? "update_pledge_expected_payment" : null,
          },
        });
      }
      return updated;
    });
    if (!row) return notFound(res, "expected payment");
    res.json(row);
};

router.patch(
  "/pledge-expected-payments/:id",
  asyncHandler((req, res) => activityCommandResponse(res, () => updatePledgeExpectedPaymentCommand(req, res, "ui"))),
);

router.delete(
  "/pledge-expected-payments/:id",
  asyncHandler(async (req, res) => activityCommandResponse(res, async () => {
    const id = paramId(req);
    const [existing] = await db.select().from(pledgeExpectedPayments).where(eq(pledgeExpectedPayments.id, id));
    if (!existing) return notFound(res, "expected payment");
    const freeze = await resolvePledgeFreezeById(existing.pledgeOrOpportunityId);
    if (freeze.frozen) return respondFrozen(res, freeze);
    // Plan line items are hard-deleted (like pledge allocations): they are
    // forecast rows, not financial facts — the documented archive exception.
    await db.transaction(async (tx) => {
      const [before] = await tx.select().from(pledgeExpectedPayments).where(eq(pledgeExpectedPayments.id, id)).for("update");
      if (!before) return;
      await tx.delete(pledgeExpectedPayments).where(eq(pledgeExpectedPayments.id, id));
      await assertFinalizedPledgePlanInTransaction(tx, before.pledgeOrOpportunityId);
      await recordAudit(tx, req, {
        action: "delete",
        entityType: "pledge_expected_payment",
        entityId: id,
        summary: "Deleted pledge expected payment",
        changes: diffChanges(before, undefined, Object.keys(before)),
        metadata: { source: "ui" },
      });
    });
    res.status(204).end();
  })),
);

export default router;
