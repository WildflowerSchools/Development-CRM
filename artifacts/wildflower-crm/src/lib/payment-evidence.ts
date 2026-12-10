export type AccountingEvidenceReference = {
  stagedPaymentId?: string | null;
};

/**
 * Bank-sourced payments count as payment evidence before QuickBooks posting.
 * The imported staged-payment ID is the evidence that the accounting record
 * exists; keep this label derived instead of storing a second status.
 */
export function accountingPostingLabel(
  record: AccountingEvidenceReference,
): "Not yet posted in QBO" | null {
  return record.stagedPaymentId ? null : "Not yet posted in QBO";
}

export const ACCOUNTING_NOT_POSTED_TOOLTIP =
  "No QuickBooks Online record is linked to this payment yet. It was recorded from the bank side (for example a check or wire on a bank deposit) and accounting hasn't posted it in QBO.";
