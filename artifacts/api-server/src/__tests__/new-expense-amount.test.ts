import { describe, expect, it } from "vitest";
import {
  assertNewExpenseAmount,
  capNewExpenseAmount,
  prorateNewExpenseAmount,
} from "../lib/newExpenseAmount";

describe("assertNewExpenseAmount", () => {
  it("accepts blank, zero, partial and full amounts", () => {
    for (const newExpenseAmount of [null, undefined, "0", "40", "99.99", "100.00"]) {
      expect(() =>
        assertNewExpenseAmount({ subAmount: "100.00", newExpenseAmount }),
      ).not.toThrow();
    }
    expect(() =>
      assertNewExpenseAmount({ subAmount: null, newExpenseAmount: "40" }),
    ).not.toThrow();
  });

  it("refuses more than the allocation, negatives and text", () => {
    for (const newExpenseAmount of ["100.01", "-1", "lots", "", "1e3", "1.234"]) {
      expect(() =>
        assertNewExpenseAmount({ subAmount: "100.00", newExpenseAmount }),
      ).toThrow();
    }
  });
});

describe("capNewExpenseAmount", () => {
  it("keeps the entered amount until the line is smaller", () => {
    expect(capNewExpenseAmount("40.00", "50.00")).toBe("40.00");
    expect(capNewExpenseAmount("40.00", "30.00")).toBe("30.00");
    expect(capNewExpenseAmount(null, "30.00")).toBeNull();
  });
});

describe("prorateNewExpenseAmount", () => {
  it("takes the payment's share and keeps blank blank", () => {
    expect(prorateNewExpenseAmount("40.00", "50.00", 100)).toBe("20.00");
    expect(prorateNewExpenseAmount("0.00", "50.00", 100)).toBe("0.00");
    expect(prorateNewExpenseAmount(null, "50.00", 100)).toBeNull();
  });

  it("never exceeds the noted amount or the payment", () => {
    expect(prorateNewExpenseAmount("40.00", "150.00", 100)).toBe("40.00");
    expect(prorateNewExpenseAmount("40.00", "10.00", 0)).toBe("10.00");
  });
});
