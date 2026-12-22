import { ActivityMutationError } from "./activityMutations";

/**
 * `new_expense_amount` on an allocation: how much of that line's money must pay
 * for new expenses that aren't in the current forecast. NULL means nobody has
 * said; 0 means none. It can never exceed the line's own amount.
 */
type AllocationMoney = {
  subAmount?: string | null;
  newExpenseAmount?: string | null;
};

const toCents = (value: string | number) => Math.round(Number(value) * 100);
const fromCents = (value: number) => (value / 100).toFixed(2);

/** Pass the merged row on an edit, so lowering the amount is checked too. */
export function assertNewExpenseAmount(allocation: AllocationMoney): void {
  if (allocation.newExpenseAmount == null) return;
  if (!/^\d+(\.\d{1,2})?$/.test(allocation.newExpenseAmount.trim())) {
    throw new ActivityMutationError(
      400,
      "The new-expense amount must be a dollar amount of zero or more.",
      "invalid_new_expense_amount",
    );
  }
  if (
    allocation.subAmount != null &&
    toCents(allocation.newExpenseAmount) > toCents(allocation.subAmount)
  ) {
    throw new ActivityMutationError(
      400,
      "The new-expense amount can't be more than the allocation's amount.",
      "new_expense_amount_exceeds_allocation",
    );
  }
}

/** Keep a noted amount as entered unless the line shrinks below it. */
export function capNewExpenseAmount(
  newExpenseAmount: string | null,
  subAmount: string | null,
): string | null {
  if (newExpenseAmount == null || subAmount == null) return newExpenseAmount;
  return fromCents(
    Math.max(0, Math.min(toCents(newExpenseAmount), toCents(subAmount))),
  );
}

/**
 * The part of a noted amount that travels with `part` dollars out of `whole`.
 * With no usable whole there is nothing to prorate against, so it is capped.
 */
export function prorateNewExpenseAmount(
  newExpenseAmount: string | null,
  part: string | null,
  whole: string | number | null,
): string | null {
  if (newExpenseAmount == null || part == null) return newExpenseAmount;
  const wholeCents = toCents(whole ?? 0);
  if (!(wholeCents > 0)) return capNewExpenseAmount(newExpenseAmount, part);
  const share = Math.min(1, toCents(part) / wholeCents);
  return capNewExpenseAmount(
    fromCents(Math.round(toCents(newExpenseAmount) * share)),
    part,
  );
}
