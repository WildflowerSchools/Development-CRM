import { describe, expect, it } from "vitest";
import {
  deriveReconciliationMatchStatus,
  hasReconciliationCodingMismatch,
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

  it("treats an excluded component as explained bank-side money", () => {
    expect(
      deriveReconciliationMatchStatus({
        ...base,
        bankTotal: 140,
        quickbooksTotal: 100,
        explainedBankPortions: 40,
      }).status,
    ).toBe("balanced");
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

  it("covers implicit records, grouped rollups, fees, refunds, and check batches", () => {
    expect(deriveReconciliationMatchStatus({
      ...base, bankTotal: 80, quickbooksTotal: 0, giftTotal: 0, hasGift: false,
    })).toMatchObject({ status: "money_no_gift", flags: ["not_booked"] });
    expect(deriveReconciliationMatchStatus({
      ...base, bankTotal: 0, quickbooksTotal: 100, giftTotal: 0, hasGift: false,
    }).status).toBe("no_money");
    // A payout's gross gifts less Stripe fee and refund lands at the bank.
    expect(deriveReconciliationMatchStatus({
      ...base, bankTotal: 92, quickbooksTotal: 92, feeAdjustments: 8,
    }).status).toBe("balanced");
    // A check batch and two QBO lines are evaluated only by their group totals.
    expect(deriveReconciliationMatchStatus({
      ...base, bankTotal: 100, giftTotal: 100, quickbooksTotal: 100,
    }).status).toBe("balanced");
  });

  it("compares live allocation coding against populated QuickBooks dimensions", () => {
    expect(hasReconciliationCodingMismatch(
      [{ entityId: "entity_1", objectCode: "4000", revenueLocation: "HQ", revenueClass: "General" }],
      [{ entityId: "entity_1", objectCode: "4000", revenueLocation: "HQ", revenueClass: "General" }],
    )).toBe(false);
    expect(hasReconciliationCodingMismatch(
      [{ entityId: "entity_1", objectCode: "4000", revenueLocation: "HQ", revenueClass: "General" }],
      [{ entityId: "entity_1", objectCode: "4100", revenueLocation: "HQ", revenueClass: "General" }],
    )).toBe(true);
    expect(hasReconciliationCodingMismatch(
      [{ objectCode: "4000" }],
      [{}],
    )).toBe(false);
  });
});
