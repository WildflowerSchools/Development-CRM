/**
 * The only status derivation for reconciliation match groups. Routes and
 * reports pass normalized source facts here rather than persisting a status.
 */
export type ReconciliationMatchStatus =
  | "not_fundraising"
  | "off_books"
  | "balanced"
  | "money_no_gift"
  | "not_booked"
  | "no_money"
  | "out_of_balance";

export interface ReconciliationMatchTotals {
  bankTotal: number;
  quickbooksTotal: number;
  giftTotal: number;
  /** Positive amounts deducted from gross gifts to reach bank net. */
  feeAdjustments: number;
  /** Non-fundraising portions that explain additional bank-side money. */
  explainedBankPortions?: number;
  hasGift: boolean;
  allGiftsOffBooks: boolean;
  notFundraisingReason?: string | null;
  codingMismatch?: boolean;
}

export interface ReconciliationCodingDimensions {
  entityId?: string | null;
  objectCode?: string | null;
  revenueLocation?: string | null;
  revenueClass?: string | null;
}

/**
 * QuickBooks dimensions are optional source facts. A populated QB dimension
 * must agree with one allocation's live derived coding; blank QB dimensions
 * are not evidence of a mismatch.
 */
export function hasReconciliationCodingMismatch(
  allocationCoding: ReconciliationCodingDimensions[],
  quickbooksCoding: ReconciliationCodingDimensions[],
): boolean {
  if (allocationCoding.length === 0 || quickbooksCoding.length === 0) return false;
  return quickbooksCoding.some((qb) => {
    const populated = Object.entries(qb).filter(([, value]) => value != null && value !== "");
    if (populated.length === 0) return false;
    return !allocationCoding.some((allocation) =>
      populated.every(([key, value]) => allocation[key as keyof ReconciliationCodingDimensions] === value),
    );
  });
}

export interface DerivedReconciliationMatchStatus {
  status: ReconciliationMatchStatus;
  /** Non-primary conditions that remain actionable on the same group. */
  flags: Array<"not_booked" | "coding_mismatch" | "needs_review">;
  expectedBankTotal: number;
  bankDifference: number;
  quickbooksDifferenceToGross: number;
  quickbooksDifferenceToNet: number;
}

const cents = (value: number) => Math.round((value + Number.EPSILON) * 100);
const equalMoney = (a: number, b: number) => cents(a) === cents(b);

/**
 * Accepts both valid QB conventions:
 * - QB has a gross donor line, so its total equals the CRM gross gift total.
 * - QB has a net deposit or gross line plus a negative fee line, so its total
 *   equals the bank net total.
 */
export function deriveReconciliationMatchStatus(
  input: ReconciliationMatchTotals,
): DerivedReconciliationMatchStatus {
  const expectedBankTotal =
    input.giftTotal - input.feeAdjustments + (input.explainedBankPortions ?? 0);
  const hasBank = !equalMoney(input.bankTotal, 0);
  const hasQuickbooks = !equalMoney(input.quickbooksTotal, 0);
  const hasGifts = input.hasGift && !equalMoney(input.giftTotal, 0);
  const flags: DerivedReconciliationMatchStatus["flags"] = [];
  if (input.codingMismatch) flags.push("coding_mismatch");

  let status: ReconciliationMatchStatus;
  if (input.notFundraisingReason?.trim()) {
    status = "not_fundraising";
  } else if (hasGifts && !hasBank && !hasQuickbooks && input.allGiftsOffBooks) {
    status = "off_books";
  } else if (
    hasGifts &&
    equalMoney(input.bankTotal, expectedBankTotal) &&
    (equalMoney(input.quickbooksTotal, input.giftTotal) ||
      equalMoney(input.quickbooksTotal, expectedBankTotal))
  ) {
    status = "balanced";
  } else if (input.bankTotal > 0 && !hasGifts) {
    status = "money_no_gift";
    if (!hasQuickbooks) flags.push("not_booked");
  } else if (input.bankTotal > 0 && !hasQuickbooks && hasGifts) {
    status = "not_booked";
  } else if (!hasBank && (hasGifts || hasQuickbooks)) {
    status = "no_money";
  } else {
    status = "out_of_balance";
  }

  return {
    status,
    flags,
    expectedBankTotal,
    bankDifference: input.bankTotal - expectedBankTotal,
    quickbooksDifferenceToGross: input.quickbooksTotal - input.giftTotal,
    quickbooksDifferenceToNet: input.quickbooksTotal - expectedBankTotal,
  };
}

export function isQboTodoOpen(status: DerivedReconciliationMatchStatus): boolean {
  return (
    status.status === "not_booked" ||
    status.status === "out_of_balance" ||
    status.flags.includes("coding_mismatch")
  );
}
