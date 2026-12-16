import { describe, expect, it } from "vitest";
import {
  deriveReconciliationMatchStatus,
  isQboTodoOpen,
} from "../lib/reconciliationMatchStatus";

const base = {
  bankTotal: 100,
  quickbooksTotal: 100,
  giftTotal: 100,
  feeAdjustments: 0,
  hasGift: true,
  allGiftsOffBooks: false,
};

describe("deriveReconciliationMatchStatus", () => {
  it("accepts gross and net QuickBooks conventions", () => {
    expect(deriveReconciliationMatchStatus({ ...base, feeAdjustments: 4.15, bankTotal: 95.85 }).status).toBe("balanced");
    expect(deriveReconciliationMatchStatus({ ...base, feeAdjustments: 4.15, bankTotal: 95.85, quickbooksTotal: 95.85 }).status).toBe("balanced");
  });

  it("derives each primary gap state and secondary flags", () => {
    expect(deriveReconciliationMatchStatus({ ...base, notFundraisingReason: "returned" }).status).toBe("not_fundraising");
    expect(deriveReconciliationMatchStatus({ ...base, bankTotal: 0, quickbooksTotal: 0, allGiftsOffBooks: true }).status).toBe("off_books");
    expect(deriveReconciliationMatchStatus({ ...base, giftTotal: 0, hasGift: false, quickbooksTotal: 0 }).status).toBe("money_no_gift");
    expect(deriveReconciliationMatchStatus({ ...base, quickbooksTotal: 0 }).status).toBe("not_booked");
    expect(deriveReconciliationMatchStatus({ ...base, bankTotal: 0, quickbooksTotal: 100 }).status).toBe("no_money");
    expect(deriveReconciliationMatchStatus({ ...base, bankTotal: 99 }).status).toBe("out_of_balance");
    const flagged = deriveReconciliationMatchStatus({ ...base, codingMismatch: true });
    expect(flagged.flags).toEqual(["coding_mismatch"]);
    expect(isQboTodoOpen(flagged)).toBe(true);
  });
});
