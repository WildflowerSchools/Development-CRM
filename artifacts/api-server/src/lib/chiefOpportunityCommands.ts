import { z } from "zod";
import {
  CreateOpportunityOrPledgeBody,
  UpdateOpportunityOrPledgeBody,
  CreatePledgeExpectedPaymentBody,
  UpdatePledgeExpectedPaymentBody,
  ReplacePledgeExpectedPaymentsBody,
  CreatePledgeAllocationBody,
  UpdatePledgeAllocationBody,
  ReplacePledgeAllocationsBody,
  RecordVerbalCommitmentBody,
  AddCommitmentEvidenceBody,
  FinalizePledgeBody,
  validateOppInvariants,
  validateOppProjectedCloseTiming,
} from "@workspace/api-zod";
import {
  createOpportunityCommand,
  updateOpportunityCommand,
} from "../routes/opportunitiesAndPledges";
import {
  addCommitmentEvidenceCommand,
  finalizePledgeCommand,
  recordVerbalCommitmentCommand,
} from "../routes/opportunityCommitments";
import {
  createPledgeExpectedPaymentCommand,
  updatePledgeExpectedPaymentCommand,
  replacePledgeExpectedPaymentsCommand,
} from "../routes/pledgeExpectedPayments";
import {
  createPledgeAllocationCommand,
  updatePledgeAllocationCommand,
  replacePledgeAllocationsCommand,
} from "../routes/pledgeAllocations";

const id = z.string().trim().min(1).max(300);
const opportunityFields = {
  organizationId: true, individualGiverPersonId: true, householdId: true,
  name: true, type: true, loanOrGrant: true, disbursementModel: true,
  askAmount: true, stage: true, lossType: true, lossReason: true,
  ownerUserId: true, projectedCloseDate: true, projectedCloseMonthsOut: true,
  winProbability: true, applicationDeadline: true, reportingRequired: true,
  primaryContactPersonId: true, individualAdvisorPersonId: true,
  paymentDetails: true, usageNotes: true,
  // Lets the connector mark lost/dormant (lossType + date + reason) and
  // reopen, through the same close-transition validation as the screen.
  actualCompletionDate: true,
} as const;
const addIssues = (
  issues: { path: string; message: string }[],
  ctx: z.RefinementCtx,
) => {
  for (const issue of issues) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [issue.path],
      message: issue.message,
    });
  }
};

const createOpportunityFields = CreateOpportunityOrPledgeBody.pick(opportunityFields)
  .strict()
  .superRefine((body, ctx) => {
    addIssues(validateOppInvariants(body), ctx);
    addIssues(validateOppProjectedCloseTiming(body), ctx);
  });
const updateOpportunityFields = UpdateOpportunityOrPledgeBody.pick(opportunityFields).strict();

export const opportunitySchemas = {
  create_opportunity: z.object({ fields: createOpportunityFields }).strict(),
  update_opportunity: z.object({ id, fields: updateOpportunityFields }).strict(),
  record_verbal_commitment: z.object({ id, fields: RecordVerbalCommitmentBody.strict() }).strict(),
  add_commitment_evidence: z.object({ id, fields: AddCommitmentEvidenceBody.strict() }).strict(),
  finalize_pledge: z.object({ id, fields: FinalizePledgeBody.strict() }).strict(),
  create_pledge_expected_payment: z.object({ fields: CreatePledgeExpectedPaymentBody.strict() }).strict(),
  update_pledge_expected_payment: z.object({ id, fields: UpdatePledgeExpectedPaymentBody.strict() }).strict(),
  replace_pledge_expected_payments: z.object({ fields: ReplacePledgeExpectedPaymentsBody.strict() }).strict(),
  create_pledge_allocation: z.object({ fields: CreatePledgeAllocationBody.strict() }).strict(),
  update_pledge_allocation: z.object({ id, fields: UpdatePledgeAllocationBody.strict() }).strict(),
  replace_pledge_allocations: z.object({ fields: ReplacePledgeAllocationsBody.strict() }).strict(),
};

export const opportunityCommands = {
  create_opportunity: { command: createOpportunityCommand, entityType: "opportunity", collection: "opportunities-and-pledges", page: "opportunities" },
  update_opportunity: { command: updateOpportunityCommand, entityType: "opportunity", collection: "opportunities-and-pledges", page: "opportunities" },
  record_verbal_commitment: { command: recordVerbalCommitmentCommand, entityType: "opportunity", collection: "opportunities-and-pledges", page: "opportunities" },
  add_commitment_evidence: { command: addCommitmentEvidenceCommand, entityType: "opportunity", collection: "opportunities-and-pledges", page: "opportunities" },
  finalize_pledge: { command: finalizePledgeCommand, entityType: "pledge", collection: "opportunities-and-pledges", page: "pledges" },
  create_pledge_expected_payment: { command: createPledgeExpectedPaymentCommand, entityType: "pledge_expected_payment", collection: "pledge-expected-payments", page: "pledges" },
  update_pledge_expected_payment: { command: updatePledgeExpectedPaymentCommand, entityType: "pledge_expected_payment", collection: "pledge-expected-payments", page: "pledges" },
  replace_pledge_expected_payments: { command: replacePledgeExpectedPaymentsCommand, entityType: "pledge_expected_payment_plan", collection: "pledge-expected-payments", page: "pledges" },
  create_pledge_allocation: { command: createPledgeAllocationCommand, entityType: "pledge_allocation", collection: "pledge-allocations", page: "pledges" },
  update_pledge_allocation: { command: updatePledgeAllocationCommand, entityType: "pledge_allocation", collection: "pledge-allocations", page: "pledges" },
  replace_pledge_allocations: { command: replacePledgeAllocationsCommand, entityType: "pledge_allocation_plan", collection: "pledge-allocations", page: "pledges" },
};
