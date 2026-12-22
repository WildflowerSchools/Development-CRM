import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import {
  opportunitiesAndPledges,
  pledgeAllocations,
  pledgeExpectedPayments,
  commitmentEvidence,
  users,
} from "@workspace/db/schema";
import {
  AddCommitmentEvidenceBody,
  RecordVerbalCommitmentBody,
  FinalizePledgeBody,
  RecordSignedPledgeBody,
} from "@workspace/api-zod";
import { and, eq, isNull } from "drizzle-orm";
import { requireAuth } from "../middlewares/requireAuth";
import {
  asyncHandler,
  notFound,
  newId,
  paramId,
  parseOrBadRequest,
} from "../lib/helpers";
import { auditCreate, auditUpdate } from "../lib/audit";
import { ActivityMutationError } from "../lib/activityMutations";
import { assertNewExpenseAmount } from "../lib/newExpenseAmount";
import {
  applyDerivedOppFields,
  evidenceLevelRank,
  isConditionalPledge,
  type CommitmentEvidenceLevel,
} from "../lib/pledgeStage";
import { getAppUser } from "../lib/appRequest";
import {
  resolvePledgeFreeze,
  respondFrozen,
  type FreezeDecision,
} from "../lib/freezeGuard";
import type { ChiefCommand } from "../lib/chiefCommand";

const router: IRouter = Router();
router.use(requireAuth);

const RETIRED_ALLOCATION_STATUSES = [
  "abandoned",
  "superseded",
  "superseded_by_pledge",
  "superseded_by_gift",
] as const;

function money(value: string | number | null | undefined): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function sameMoney(a: number, b: number): boolean {
  return Math.abs(a - b) < 0.005;
}

function hasOwn(
  value: object,
  key: PropertyKey,
): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function lifecycleResult(row: typeof opportunitiesAndPledges.$inferSelect) {
  return {
    id: row.id,
    commitmentPath: row.commitmentPath,
    verbalCommitmentAt: row.verbalCommitmentAt,
    commitmentEvidenceLevel: row.commitmentEvidenceLevel ?? null,
    pledgeCommittedAt: row.pledgeCommittedAt,
    outcomeType:
      row.pledgeCommittedAt != null
        ? "pledge"
        : money(row.paid) > 0
          ? "gift"
          : null,
    status: row.status,
    stage: row.stage,
    awardedAmount: row.awardedAmount,
    paidAmount: row.paid,
  };
}

type FinalizationError = { error: string; message: string; details?: unknown };
type TransactionExecutor = Pick<typeof db, "select" | "update">;

/** Validates the plan totals without changing lifecycle fields. Shared by
 * finalization and by edits to an already-finalized pledge. */
export async function validatePledgePlanInTransaction(
  tx: Pick<typeof db, "select">,
  pledge: typeof opportunitiesAndPledges.$inferSelect,
): Promise<{ ok: true } | { error: FinalizationError }> {
  const awarded = money(pledge.awardedAmount);
  const allocations = await tx.select().from(pledgeAllocations)
    .where(eq(pledgeAllocations.pledgeOrOpportunityId, pledge.id));
  const retiredStatuses = new Set<string>(RETIRED_ALLOCATION_STATUSES);
  const activeAllocations = allocations.filter((row) => !row.status || !retiredStatuses.has(row.status));
  const allocationTotal = activeAllocations.reduce((sum, row) => sum + money(row.subAmount), 0);
  if (pledge.disbursementModel === "cost_reimbursement") {
    if (allocationTotal <= 0 || allocationTotal > awarded + 0.005) {
      return { error: { error: "invalid_reimbursement_plan", message: "Cost-reimbursement allocations must total more than zero and may not exceed the award ceiling." } };
    }
  } else if (!sameMoney(allocationTotal, awarded)) {
    return { error: { error: "allocation_total_mismatch", message: "Allocation amounts must total the confirmed pledge amount.", details: { awardedAmount: awarded.toFixed(2), allocationTotal: allocationTotal.toFixed(2) } } };
  }
  const missingCondition = activeAllocations.find((row) => isConditionalPledge(row.conditional) && !row.conditions?.trim());
  if (missingCondition) return { error: { error: "condition_details_required", message: "Every conditional allocation must describe its conditions before finalizing.", details: { allocationId: missingCondition.id } } };
  if (pledge.disbursementModel !== "cost_reimbursement") {
    const expected = await tx.select().from(pledgeExpectedPayments)
      .where(eq(pledgeExpectedPayments.pledgeOrOpportunityId, pledge.id));
    if (!expected.length) return { error: { error: "payment_schedule_required", message: "Add at least one expected payment before finalizing this fixed commitment." } };
    if (expected.some((row) => money(row.amount) <= 0)) return { error: { error: "payment_schedule_amount_required", message: "Every expected payment needs an amount greater than zero." } };
    const expectedTotal = expected.reduce((sum, row) => sum + money(row.amount), 0);
    if (!sameMoney(expectedTotal, awarded)) return { error: { error: "payment_schedule_total_mismatch", message: "Expected payment amounts must total the confirmed pledge amount.", details: { awardedAmount: awarded.toFixed(2), expectedPaymentTotal: expectedTotal.toFixed(2) } } };
  }
  return { ok: true };
}

export async function assertFinalizedPledgePlanInTransaction(
  tx: Pick<typeof db, "select">,
  pledgeId: string,
) {
  const [pledge] = await tx.select().from(opportunitiesAndPledges)
    .where(eq(opportunitiesAndPledges.id, pledgeId));
  if (!pledge?.pledgeCommittedAt) return;
  const result = await validatePledgePlanInTransaction(tx, pledge);
  if ("error" in result) {
    throw new ActivityMutationError(400, result.error.message, result.error.error, result.error.details as Record<string, unknown> | undefined);
  }
}

/**
 * The sole transactional finalization boundary for an already-configured
 * pledge. Callers must hold the opportunity row lock. It intentionally does
 * not derive status or audit: those happen after the enclosing transaction
 * commits.
 */
async function finalizePledgeInTransaction(
  tx: TransactionExecutor,
  before: typeof opportunitiesAndPledges.$inferSelect,
  pledgeCommittedAt: string,
): Promise<
  | { freeze: Extract<FreezeDecision, { frozen: true }> }
  | { error: FinalizationError }
  | { ok: true }
> {
  const freeze = await resolvePledgeFreeze(
    before.actualCompletionDate,
    before.actualCompletionDate ?? pledgeCommittedAt,
  );
  if (freeze.frozen) return { freeze };
  if (before.archivedAt) {
    return {
      error: {
        error: "opportunity_archived",
        message: "Restore this opportunity before finalizing the pledge.",
      },
    };
  }
  if (before.lossType) {
    return {
      error: {
        error: "opportunity_closed",
        message: "Reopen this opportunity before finalizing the pledge.",
      },
    };
  }
  if (before.pledgeCommittedAt) return { ok: true };
  if (
    before.commitmentPath !== "written_pledge" &&
    before.commitmentPath !== "verbal_pledge"
  ) {
    return {
      error: {
        error: "pledge_path_required",
        message:
          "Record a written-pledge or verbal-pledge commitment before finalizing.",
      },
    };
  }
  if (before.commitmentPath === "written_pledge" && !before.grantLetterUrl) {
    return {
      error: {
        error: "pledge_document_required",
        message:
          "A written pledge requires an uploaded pledge document before it can be finalized.",
      },
    };
  }

  const awarded = money(before.awardedAmount);
  if (awarded <= 0) {
    return {
      error: {
        error: "awarded_amount_required",
        message: "Enter the confirmed pledge amount before finalizing.",
      },
    };
  }

  const allocations = await tx
    .select()
    .from(pledgeAllocations)
    .where(eq(pledgeAllocations.pledgeOrOpportunityId, before.id));
  const retiredStatuses = new Set<string>(RETIRED_ALLOCATION_STATUSES);
  const activeAllocations = allocations.filter(
    (row) => !row.status || !retiredStatuses.has(row.status),
  );
  if (activeAllocations.length === 0) {
    return {
      error: {
        error: "pledge_allocations_required",
        message: "Add at least one allocation before finalizing the pledge.",
      },
    };
  }
  // A fund may stay undecided while the opportunity is open, but not once the
  // money is promised. Only this boundary checks it, so older pledges without a
  // fund can still be edited.
  const missingFund = activeAllocations.find((row) => row.entityId == null);
  if (missingFund) {
    return {
      error: {
        error: "allocation_fund_required",
        message: "Choose a fund for every allocation before finalizing the pledge.",
        details: { allocationId: missingFund.id },
      },
    };
  }
  const allocationTotal = activeAllocations.reduce(
    (sum, row) => sum + money(row.subAmount),
    0,
  );
  if (before.disbursementModel === "cost_reimbursement") {
    if (allocationTotal <= 0 || allocationTotal > awarded + 0.005) {
      return {
        error: {
          error: "invalid_reimbursement_plan",
          message:
            "Cost-reimbursement allocations must total more than zero and may not exceed the award ceiling.",
        },
      };
    }
  } else if (!sameMoney(allocationTotal, awarded)) {
    return {
      error: {
        error: "allocation_total_mismatch",
        message:
          "Allocation amounts must total the confirmed pledge amount before finalizing.",
        details: {
          awardedAmount: awarded.toFixed(2),
          allocationTotal: allocationTotal.toFixed(2),
        },
      },
    };
  }
  const missingCondition = activeAllocations.find(
    (row) => isConditionalPledge(row.conditional) && !row.conditions?.trim(),
  );
  if (missingCondition) {
    return {
      error: {
        error: "condition_details_required",
        message:
          "Every conditional allocation must describe its conditions before finalizing.",
        details: { allocationId: missingCondition.id },
      },
    };
  }
  if (before.disbursementModel !== "cost_reimbursement") {
    const expected = await tx
      .select()
      .from(pledgeExpectedPayments)
      .where(eq(pledgeExpectedPayments.pledgeOrOpportunityId, before.id));
    if (expected.length === 0) {
      return {
        error: {
          error: "payment_schedule_required",
          message:
            "Add at least one expected payment before finalizing this fixed commitment.",
        },
      };
    }
    if (expected.some((row) => money(row.amount) <= 0)) {
      return {
        error: {
          error: "payment_schedule_amount_required",
          message:
            "Every expected payment needs an amount greater than zero.",
        },
      };
    }
    const expectedTotal = expected.reduce(
      (sum, row) => sum + money(row.amount),
      0,
    );
    if (!sameMoney(expectedTotal, awarded)) {
      return {
        error: {
          error: "payment_schedule_total_mismatch",
          message:
            "Expected payment amounts must total the confirmed pledge amount.",
          details: {
            awardedAmount: awarded.toFixed(2),
            expectedPaymentTotal: expectedTotal.toFixed(2),
          },
        },
      };
    }
  }
  for (const allocation of activeAllocations) {
    await tx
      .update(pledgeAllocations)
      .set({
        status: isConditionalPledge(allocation.conditional)
          ? "committed_with_conditions"
          : "committed",
        updatedAt: new Date(),
      })
      .where(eq(pledgeAllocations.id, allocation.id));
  }
  await tx
    .update(opportunitiesAndPledges)
    .set({
      pledgeCommittedAt,
      actualCompletionDate: before.actualCompletionDate ?? pledgeCommittedAt,
      writtenPledge: true,
      stage: before.stage === "complete" ? "verbal_confirmation" : before.stage,
      updatedAt: new Date(),
    })
    .where(eq(opportunitiesAndPledges.id, before.id));
  return { ok: true };
}


type EvidenceInput = {
  level: CommitmentEvidenceLevel;
  evidenceDate: string;
  heardByUserId?: string | null;
  heardByName?: string | null;
  evidenceUrl?: string | null;
  evidenceFilename?: string | null;
  note?: string | null;
};

const LEVEL_LABEL: Record<CommitmentEvidenceLevel, string> = {
  verbal: "verbal",
  informal_written: "informal written",
  formal_agreement: "formal agreement",
};

function trimmed(value: string | null | undefined): string | null {
  const t = value?.trim();
  return t ? t : null;
}

/**
 * Checks one piece of commitment evidence and returns the row to insert.
 * Verbal needs who heard it (defaults to the person recording it); informal
 * written needs a link to the email or message; a formal agreement needs a
 * link and a display name, like the grant letter it becomes.
 */
async function buildEvidenceRow(
  exec: Pick<typeof db, "select">,
  opportunityId: string,
  input: EvidenceInput,
  actorId: string | null,
): Promise<{ row: typeof commitmentEvidence.$inferInsert } | { error: FinalizationError }> {
  const heardByName = trimmed(input.heardByName);
  let heardByUserId = trimmed(input.heardByUserId);
  const evidenceUrl = trimmed(input.evidenceUrl);
  const evidenceFilename = trimmed(input.evidenceFilename);
  if (input.level === "verbal") {
    if (!heardByUserId && !heardByName) heardByUserId = actorId;
    if (!heardByUserId && !heardByName) {
      return { error: { error: "heard_by_required", message: "Say who heard the verbal yes." } };
    }
  } else if (!evidenceUrl) {
    return {
      error: {
        error: "evidence_link_required",
        message: input.level === "formal_agreement"
          ? "A formal agreement needs a link to the signed agreement or grant letter."
          : "An informal written yes needs a link to the email or message.",
      },
    };
  }
  if (input.level === "formal_agreement" && !evidenceFilename) {
    return { error: { error: "evidence_filename_required", message: "Give the signed agreement a display name." } };
  }
  if (evidenceUrl && !/^https?:\/\//i.test(evidenceUrl)) {
    return { error: { error: "evidence_link_invalid", message: "The evidence link must start with http:// or https://." } };
  }
  if (heardByUserId) {
    const [user] = await exec.select({ id: users.id, archivedAt: users.archivedAt })
      .from(users).where(eq(users.id, heardByUserId)).limit(1);
    if (!user || user.archivedAt) {
      return { error: { error: "heard_by_user_not_found", message: "Who heard it must be an active CRM user (or give a name instead)." } };
    }
  }
  return {
    row: {
      id: newId(),
      opportunityId,
      level: input.level,
      evidenceDate: input.evidenceDate,
      heardByUserId: input.level === "verbal" ? heardByUserId : null,
      heardByName: input.level === "verbal" ? heardByName : null,
      evidenceUrl: input.level === "verbal" ? null : evidenceUrl,
      evidenceFilename: input.level === "verbal" ? null : evidenceFilename,
      note: trimmed(input.note),
      recordedByUserId: actorId,
    },
  };
}

export const recordVerbalCommitmentCommand: ChiefCommand = async (req, res, origin) => {
    const body = parseOrBadRequest(RecordVerbalCommitmentBody, req.body, res);
    if (!body) return;
    const id = paramId(req);

    const [before] = await db
      .select()
      .from(opportunitiesAndPledges)
      .where(eq(opportunitiesAndPledges.id, id))
      .limit(1);
    if (!before) return notFound(res, "opportunity");
    if (before.archivedAt) {
      res.status(409).json({
        error: "opportunity_archived",
        message: "Restore this opportunity before recording a commitment.",
      });
      return;
    }
    if (before.lossType) {
      res.status(409).json({
        error: "opportunity_closed",
        message: "Reopen this opportunity before recording a commitment.",
      });
      return;
    }
    if (before.pledgeCommittedAt || before.writtenPledge) {
      res.status(409).json({
        error: "pledge_already_finalized",
        message:
          "This record is already a pledge. Use an audited correction rather than changing its commitment path.",
      });
      return;
    }
    if (money(before.paid) > 0) {
      res.status(409).json({
        error: "gift_already_received",
        message:
          "Money has already arrived, so this opportunity has completed as a gift.",
      });
      return;
    }
    if (money(body.confirmedAmount) <= 0) {
      res.status(400).json({
        error: "validation_error",
        message: "Confirmed amount must be greater than zero.",
      });
      return;
    }
    const freeze = await resolvePledgeFreeze(before.actualCompletionDate);
    if (freeze.frozen) {
      respondFrozen(res, freeze);
      return;
    }
    const evidence = await buildEvidenceRow(
      db,
      id,
      {
        level: body.evidence?.level ?? "verbal",
        evidenceDate: body.verbalCommitmentAt,
        heardByUserId: body.evidence?.heardByUserId,
        heardByName: body.evidence?.heardByName,
        evidenceUrl: body.evidence?.evidenceUrl,
        evidenceFilename: body.evidence?.evidenceFilename,
        note: body.evidence?.note,
      },
      getAppUser(req)?.id ?? null,
    );
    if ("error" in evidence) {
      res.status(400).json(evidence.error);
      return;
    }

    const [updated] = await db.transaction(async (tx) => {
      await tx.insert(commitmentEvidence).values(evidence.row);
      return tx
      .update(opportunitiesAndPledges)
      .set({
        commitmentPath: body.commitmentPath,
        verbalCommitmentAt: body.verbalCommitmentAt,
        awardedAmount: body.confirmedAmount,
        projectedCloseDate:
          body.expectedDate === undefined
            ? before.projectedCloseDate
            : body.expectedDate,
        stage: "verbal_confirmation",
        writtenPledge: false,
        updatedAt: new Date(),
      })
      .where(eq(opportunitiesAndPledges.id, id))
      .returning();
    });

    await applyDerivedOppFields(id);
    const [after] = await db
      .select()
      .from(opportunitiesAndPledges)
      .where(eq(opportunitiesAndPledges.id, id))
      .limit(1);
    await auditUpdate(
      req,
      "opportunity",
      id,
      before as Record<string, unknown>,
      after as Record<string, unknown>,
      [
        "commitmentPath",
        "verbalCommitmentAt",
        "awardedAmount",
        "projectedCloseDate",
        "stage",
        "commitmentEvidenceLevel",
      ],
      `Recorded ${body.commitmentPath.replaceAll("_", " ")} commitment (${LEVEL_LABEL[evidence.row.level as CommitmentEvidenceLevel]} evidence)`,
      {
        ...(origin === "chief-of-staff"
          ? { source: "chief-of-staff", tool: "record_verbal_commitment" }
          : {}),
        commitmentEvidenceId: evidence.row.id,
      },
    );
    res.json(lifecycleResult(after ?? updated!));
};

router.post(
  "/opportunities-and-pledges/:id/record-verbal-commitment",
  asyncHandler((req, res) => recordVerbalCommitmentCommand(req, res, "ui")),
);

export const addCommitmentEvidenceCommand: ChiefCommand = async (req, res, origin) => {
    const body = parseOrBadRequest(AddCommitmentEvidenceBody, req.body, res);
    if (!body) return;
    const id = paramId(req);
    let before: typeof opportunitiesAndPledges.$inferSelect | undefined;
    let failure: { status: 400 | 409; error: FinalizationError } | undefined;
    let inserted: typeof commitmentEvidence.$inferInsert | undefined;

    await db.transaction(async (tx) => {
      before = await tx
        .select()
        .from(opportunitiesAndPledges)
        .where(eq(opportunitiesAndPledges.id, id))
        .for("update")
        .then((rows) => rows[0]);
      if (!before) return;
      if (before.archivedAt) {
        failure = { status: 409, error: { error: "opportunity_archived", message: "Restore this opportunity before adding commitment evidence." } };
        return;
      }
      if (before.lossType) {
        failure = { status: 409, error: { error: "opportunity_closed", message: "Reopen this opportunity before adding commitment evidence." } };
        return;
      }
      if (!before.commitmentPath && !before.pledgeCommittedAt && !before.writtenPledge) {
        failure = { status: 409, error: { error: "commitment_required", message: "Record the commitment first (record_verbal_commitment or a signed pledge); evidence is added to a recorded yes." } };
        return;
      }
      const current = before.commitmentEvidenceLevel ?? null;
      if (evidenceLevelRank(body.level) < evidenceLevelRank(current)) {
        failure = {
          status: 409,
          error: {
            error: "evidence_weaker_than_current",
            message: `This commitment already has ${LEVEL_LABEL[current as CommitmentEvidenceLevel]} evidence; a commitment only moves up a level.`,
            details: { currentLevel: current },
          },
        };
        return;
      }
      const built = await buildEvidenceRow(tx, id, body, getAppUser(req)?.id ?? null);
      if ("error" in built) {
        failure = { status: 400, error: built.error };
        return;
      }
      inserted = built.row;
      await tx.insert(commitmentEvidence).values(built.row);
      if (body.level === "formal_agreement") {
        // The signed agreement is the grant letter: the existing rules
        // (a written pledge needs one before finalizing) keep working.
        await tx
          .update(opportunitiesAndPledges)
          .set({
            grantLetterUrl: built.row.evidenceUrl,
            grantLetterFilename: built.row.evidenceFilename,
            grantLetterUploadedAt: new Date().toISOString(),
            updatedAt: new Date(),
          })
          .where(eq(opportunitiesAndPledges.id, id));
      }
    });

    if (!before) return notFound(res, "opportunity");
    if (failure) {
      res.status(failure.status).json(failure.error);
      return;
    }
    await applyDerivedOppFields(id);
    const [after] = await db
      .select()
      .from(opportunitiesAndPledges)
      .where(eq(opportunitiesAndPledges.id, id))
      .limit(1);
    if (!after) return notFound(res, "opportunity");
    await auditUpdate(
      req,
      "opportunity",
      id,
      before as Record<string, unknown>,
      after as Record<string, unknown>,
      ["commitmentEvidenceLevel", "grantLetterUrl", "grantLetterFilename"],
      `Added ${LEVEL_LABEL[body.level]} commitment evidence`,
      {
        ...(origin === "chief-of-staff"
          ? { source: "chief-of-staff", tool: "add_commitment_evidence" }
          : {}),
        commitmentEvidenceId: inserted?.id,
      },
    );
    await auditCreate(
      req,
      "commitment_evidence",
      inserted!.id!,
      `Added ${LEVEL_LABEL[body.level]} commitment evidence`,
      {
        opportunityId: id,
        level: body.level,
        ...(origin === "chief-of-staff"
          ? { source: "chief-of-staff", tool: "add_commitment_evidence" }
          : {}),
      },
    );
    res.json(lifecycleResult(after));
};

router.post(
  "/opportunities-and-pledges/:id/commitment-evidence",
  asyncHandler((req, res) => addCommitmentEvidenceCommand(req, res, "ui")),
);

export const finalizePledgeCommand: ChiefCommand = async (req, res, origin) => {
    const body = parseOrBadRequest(FinalizePledgeBody, req.body, res);
    if (!body) return;
    const id = paramId(req);

    let before: typeof opportunitiesAndPledges.$inferSelect | undefined;
    let finalizationError: FinalizationError | undefined;
    let freezeDecision: Extract<FreezeDecision, { frozen: true }> | undefined;

    await db.transaction(async (tx) => {
      before = await tx
        .select()
        .from(opportunitiesAndPledges)
        .where(eq(opportunitiesAndPledges.id, id))
        .for("update")
        .then((rows) => rows[0]);
      if (!before) return;

      const result = await finalizePledgeInTransaction(
        tx,
        before,
        body.pledgeCommittedAt,
      );
      if ("freeze" in result) freezeDecision = result.freeze;
      if ("error" in result) finalizationError = result.error;
    });

    if (!before) return notFound(res, "opportunity");
    if (freezeDecision) {
      respondFrozen(res, freezeDecision);
      return;
    }
    if (finalizationError) {
      res.status(409).json(finalizationError);
      return;
    }

    await applyDerivedOppFields(id);
    const [after] = await db
      .select()
      .from(opportunitiesAndPledges)
      .where(eq(opportunitiesAndPledges.id, id))
      .limit(1);
    if (!after) return notFound(res, "opportunity");

    await auditUpdate(
      req,
      "pledge",
      id,
      before as Record<string, unknown>,
      after as Record<string, unknown>,
      ["pledgeCommittedAt", "actualCompletionDate", "status"],
      `Finalized ${after.commitmentPath?.replaceAll("_", " ") ?? "pledge"}`,
      origin === "chief-of-staff"
        ? { source: "chief-of-staff", tool: "finalize_pledge" }
        : null,
    );

    res.json({
      ...lifecycleResult(after),
      promptForReportingDeadlines: true,
    });
};

router.post(
  "/opportunities-and-pledges/:id/finalize-pledge",
  asyncHandler((req, res) => finalizePledgeCommand(req, res, "ui")),
);

class SignedPledgeAbort extends Error {
  constructor(
    readonly result:
      | { freeze: Extract<FreezeDecision, { frozen: true }> }
      | { error: FinalizationError; status?: 400 | 409 },
  ) {
    super("signed_pledge_validation_failed");
  }
}

router.post(
  "/opportunities-and-pledges/:id/record-signed-pledge",
  asyncHandler(async (req, res) => {
    const body = parseOrBadRequest(RecordSignedPledgeBody, req.body, res);
    if (!body) return;
    const id = paramId(req);
    let before: typeof opportunitiesAndPledges.$inferSelect | undefined;
    try {
      await db.transaction(async (tx) => {
        before = await tx
          .select()
          .from(opportunitiesAndPledges)
          .where(eq(opportunitiesAndPledges.id, id))
          .for("update")
          .then((rows) => rows[0]);
        if (!before) return;
        if (before.archivedAt) {
          throw new SignedPledgeAbort({
            error: {
              error: "opportunity_archived",
              message: "Restore this opportunity before finalizing the pledge.",
            },
          });
        }
        if (before.lossType) {
          throw new SignedPledgeAbort({
            error: {
              error: "opportunity_closed",
              message: "Reopen this opportunity before finalizing the pledge.",
            },
          });
        }
        if (before.pledgeCommittedAt || before.writtenPledge) {
          throw new SignedPledgeAbort({
            error: {
              error: "pledge_already_finalized",
              message:
                "This record is already a pledge. Use an audited correction rather than changing its commitment path.",
            },
          });
        }
        if (money(before.paid) > 0) {
          throw new SignedPledgeAbort({
            error: {
              error: "gift_already_received",
              message:
                "Money has already arrived, so this opportunity has completed as a gift.",
            },
          });
        }

        const existingAllocations = (
          await tx
            .select()
            .from(pledgeAllocations)
            .where(eq(pledgeAllocations.pledgeOrOpportunityId, id))
        ).filter(
          (allocation) =>
            !allocation.status ||
            !RETIRED_ALLOCATION_STATUSES.includes(
              allocation.status as (typeof RETIRED_ALLOCATION_STATUSES)[number],
            ),
        );
        const existingPayments = await tx
          .select()
          .from(pledgeExpectedPayments)
          .where(eq(pledgeExpectedPayments.pledgeOrOpportunityId, id));
        const existingAllocationIds = new Set(
          existingAllocations.map((allocation) => allocation.id),
        );
        const existingPaymentIds = new Set(
          existingPayments.map((payment) => payment.id),
        );
        const requestedAllocationIds = new Set(
          body.allocations.flatMap((allocation) =>
            allocation.id ? [allocation.id] : [],
          ),
        );
        const requestedPaymentIds = new Set(
          body.expectedPayments.flatMap((payment) =>
            payment.id ? [payment.id] : [],
          ),
        );
        if (
          [...requestedAllocationIds].some(
            (allocationId) => !existingAllocationIds.has(allocationId),
          ) ||
          [...requestedPaymentIds].some(
            (paymentId) => !existingPaymentIds.has(paymentId),
          )
        ) {
          throw new SignedPledgeAbort({
            error: {
              error: "plan_row_not_found",
              message:
                "A selected allocation or expected payment does not belong to this opportunity.",
            },
            status: 400,
          });
        }
        if (
          existingAllocations.some(
            (allocation) => !requestedAllocationIds.has(allocation.id),
          ) ||
          existingPayments.some(
            (payment) => !requestedPaymentIds.has(payment.id),
          )
        ) {
          throw new SignedPledgeAbort({
            error: {
              error: "unlisted_existing_plan_rows",
              message:
                "This opportunity already has allocations or expected payments that aren't in the form. Remove them on the opportunity first, or include them.",
            },
          });
        }

        const formal = await buildEvidenceRow(
          tx,
          id,
          {
            level: "formal_agreement",
            evidenceDate: body.pledgeCommittedAt,
            evidenceUrl: body.grantLetterUrl,
            evidenceFilename: body.grantLetterFilename,
          },
          getAppUser(req)?.id ?? null,
        );
        if ("error" in formal) {
          throw new SignedPledgeAbort({ error: formal.error, status: 400 });
        }
        await tx.insert(commitmentEvidence).values(formal.row);
        await tx
          .update(opportunitiesAndPledges)
          .set({
            commitmentPath: "written_pledge",
            verbalCommitmentAt: body.pledgeCommittedAt,
            awardedAmount: body.pledgeAmount,
            grantLetterUrl: body.grantLetterUrl,
            grantLetterFilename: body.grantLetterFilename,
            grantLetterUploadedAt: new Date().toISOString(),
            stage: "verbal_confirmation",
            writtenPledge: false,
            updatedAt: new Date(),
          })
          .where(eq(opportunitiesAndPledges.id, id));

        for (const allocation of body.allocations) {
          assertNewExpenseAmount({
            ...existingAllocations.find((row) => row.id === allocation.id),
            ...allocation,
          });
          const insertValues = {
            subAmount: allocation.subAmount ?? null,
            newExpenseAmount: allocation.newExpenseAmount ?? null,
            grantYear: allocation.grantYear ?? null,
            entityId: allocation.entityId ?? null,
            intendedUsage: allocation.intendedUsage ?? null,
            fundableProjectId: allocation.fundableProjectId ?? null,
            directToSchool: allocation.directToSchool ?? false,
            schoolRecipientId: allocation.schoolRecipientId ?? null,
            regionalRestrictionType:
              allocation.regionalRestrictionType ?? "unrestricted",
            otherRestrictionType: allocation.otherRestrictionType ?? "unrestricted",
            timeRestrictionType: allocation.timeRestrictionType ?? "unrestricted",
            reimbursementType: allocation.reimbursementType ?? null,
            status: "working" as const,
            contingent: allocation.contingent ?? false,
            conditions: allocation.conditions ?? null,
            conditional: allocation.conditional ?? "unconditional",
            conditionsMet: allocation.conditionsMet ?? "no",
            notes: allocation.notes ?? null,
            regionIds: allocation.regionIds ?? null,
            purposeVerbatim: allocation.purposeVerbatim ?? null,
            restrictionDescription: allocation.restrictionDescription ?? null,
            updatedAt: new Date(),
          };
          if (allocation.id) {
            // Existing rows may carry scope/restriction coding the signed-pledge
            // dialog does not edit. Only overwrite fields explicitly supplied by
            // this request; defaults belong to the new-row path below.
            const values = {
              ...(hasOwn(allocation, "subAmount")
                ? { subAmount: allocation.subAmount ?? null }
                : {}),
              ...(hasOwn(allocation, "newExpenseAmount")
                ? { newExpenseAmount: allocation.newExpenseAmount ?? null }
                : {}),
              ...(hasOwn(allocation, "grantYear")
                ? { grantYear: allocation.grantYear ?? null }
                : {}),
              ...(hasOwn(allocation, "entityId")
                ? { entityId: allocation.entityId ?? null }
                : {}),
              ...(hasOwn(allocation, "intendedUsage")
                ? { intendedUsage: allocation.intendedUsage ?? null }
                : {}),
              ...(hasOwn(allocation, "fundableProjectId")
                ? { fundableProjectId: allocation.fundableProjectId ?? null }
                : {}),
              ...(hasOwn(allocation, "directToSchool")
                ? { directToSchool: allocation.directToSchool ?? false }
                : {}),
              ...(hasOwn(allocation, "schoolRecipientId")
                ? { schoolRecipientId: allocation.schoolRecipientId ?? null }
                : {}),
              ...(hasOwn(allocation, "regionalRestrictionType")
                ? {
                    regionalRestrictionType:
                      allocation.regionalRestrictionType ?? "unrestricted",
                  }
                : {}),
              ...(hasOwn(allocation, "otherRestrictionType")
                ? {
                    otherRestrictionType:
                      allocation.otherRestrictionType ?? "unrestricted",
                  }
                : {}),
              ...(hasOwn(allocation, "timeRestrictionType")
                ? {
                    timeRestrictionType:
                      allocation.timeRestrictionType ?? "unrestricted",
                  }
                : {}),
              ...(hasOwn(allocation, "reimbursementType")
                ? { reimbursementType: allocation.reimbursementType ?? null }
                : {}),
              ...(hasOwn(allocation, "contingent")
                ? { contingent: allocation.contingent ?? false }
                : {}),
              ...(hasOwn(allocation, "conditions")
                ? { conditions: allocation.conditions ?? null }
                : {}),
              ...(hasOwn(allocation, "conditional")
                ? { conditional: allocation.conditional ?? "unconditional" }
                : {}),
              ...(hasOwn(allocation, "conditionsMet")
                ? { conditionsMet: allocation.conditionsMet ?? "no" }
                : {}),
              ...(hasOwn(allocation, "notes")
                ? { notes: allocation.notes ?? null }
                : {}),
              ...(hasOwn(allocation, "regionIds")
                ? { regionIds: allocation.regionIds ?? null }
                : {}),
              ...(hasOwn(allocation, "purposeVerbatim")
                ? { purposeVerbatim: allocation.purposeVerbatim ?? null }
                : {}),
              ...(hasOwn(allocation, "restrictionDescription")
                ? {
                    restrictionDescription:
                      allocation.restrictionDescription ?? null,
                  }
                : {}),
              updatedAt: new Date(),
            };
            await tx
              .update(pledgeAllocations)
              .set(values)
              .where(eq(pledgeAllocations.id, allocation.id));
          } else {
            await tx.insert(pledgeAllocations).values({
              id: newId(),
              pledgeOrOpportunityId: id,
              ...insertValues,
            });
          }
        }
        for (const payment of body.expectedPayments) {
          const insertValues = {
            expectedDate: payment.expectedDate,
            amount: payment.amount ?? null,
            notes: payment.notes ?? null,
            updatedAt: new Date(),
          };
          if (payment.id) {
            const values = {
              ...(hasOwn(payment, "expectedDate")
                ? { expectedDate: payment.expectedDate }
                : {}),
              ...(hasOwn(payment, "amount")
                ? { amount: payment.amount ?? null }
                : {}),
              ...(hasOwn(payment, "notes")
                ? { notes: payment.notes ?? null }
                : {}),
              updatedAt: new Date(),
            };
            await tx
              .update(pledgeExpectedPayments)
              .set(values)
              .where(eq(pledgeExpectedPayments.id, payment.id));
          } else {
            await tx.insert(pledgeExpectedPayments).values({
              id: newId(),
              pledgeOrOpportunityId: id,
              ...insertValues,
            });
          }
        }
        const configured = {
          ...before,
          commitmentPath: "written_pledge" as const,
          verbalCommitmentAt: body.pledgeCommittedAt,
          awardedAmount: body.pledgeAmount,
          grantLetterUrl: body.grantLetterUrl,
          grantLetterFilename: body.grantLetterFilename,
          writtenPledge: false,
          stage: "verbal_confirmation" as const,
        };
        const finalization = await finalizePledgeInTransaction(
          tx,
          configured,
          body.pledgeCommittedAt,
        );
        if (!("ok" in finalization)) throw new SignedPledgeAbort(finalization);
      });
    } catch (error) {
      if (error instanceof SignedPledgeAbort) {
        if ("freeze" in error.result) return respondFrozen(res, error.result.freeze);
        return res.status(error.result.status ?? 409).json(error.result.error);
      }
      if (error instanceof ActivityMutationError) {
        return res
          .status(error.status)
          .json({ error: error.errorCode, message: error.message });
      }
      throw error;
    }
    if (!before) return notFound(res, "opportunity");
    await applyDerivedOppFields(id);
    const [after] = await db
      .select()
      .from(opportunitiesAndPledges)
      .where(eq(opportunitiesAndPledges.id, id))
      .limit(1);
    if (!after) return notFound(res, "opportunity");
    await auditUpdate(
      req,
      "pledge",
      id,
      before as Record<string, unknown>,
      after as Record<string, unknown>,
      [
        "commitmentPath",
        "verbalCommitmentAt",
        "awardedAmount",
        "grantLetterUrl",
        "grantLetterFilename",
        "pledgeCommittedAt",
        "status",
      ],
      "Recorded signed written pledge",
    );
    return res.json({
      ...lifecycleResult(after),
      promptForReportingDeadlines: true,
    });
  }),
);

export default router;
