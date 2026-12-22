import { describe, expect, it } from "vitest";
import {
  intendedUseLabel,
  monthShares,
  restrictionLines,
  splitByShares,
} from "../lib/fiscalYearReportDetails";

const FY = ["2026-07", "2027-06"] as const;

describe("FY report month placement", () => {
  it("scales in-year installments down to the row total", () => {
    expect(
      monthShares(
        100,
        [
          { month: "2026-09", amount: 150 },
          { month: "2027-03", amount: 50 },
        ],
        ...FY,
        null,
      ),
    ).toEqual([
      { month: "2026-09", share: 0.75 },
      { month: "2027-03", share: 0.25 },
    ]);
  });

  it("uses in-year dates before other years and leaves the rest undated", () => {
    expect(
      monthShares(
        100,
        [
          { month: "2027-09", amount: 30 },
          { month: "2027-01", amount: 60 },
        ],
        ...FY,
        null,
      ),
    ).toEqual([
      { month: "2027-01", share: 0.6 },
      { month: "2027-09", share: 0.3 },
      { month: null, share: 0.1 },
    ]);
  });

  it("falls back to the projected close month without a plan", () => {
    expect(monthShares(100, [], ...FY, "2027-02")).toEqual([
      { month: "2027-02", share: 1 },
    ]);
  });

  it("always adds back up to the row, face and weighted", () => {
    const parts = splitByShares(100, 33.333, [
      { month: "2026-09", share: 1 / 3 },
      { month: "2026-10", share: 1 / 3 },
      { month: null, share: 1 / 3 },
    ]);
    const sum = (key: "amount" | "weightedAmount") =>
      parts.reduce((total, part) => total + Number(part[key]), 0);
    expect(sum("amount")).toBeCloseTo(100, 9);
    expect(sum("weightedAmount")).toBeCloseTo(33.333, 9);
  });
});

describe("FY report labels", () => {
  const use = {
    entityName: "Wildflower Foundation",
    intendedUsage: "gen_ops",
    fundableProjectId: null,
    projectName: null,
    seedFund: false,
  };
  it("names the entity and purpose, and the Seed Fund on its own", () => {
    expect(intendedUseLabel(use)).toBe(
      "Wildflower Foundation · General operating",
    );
    expect(intendedUseLabel({ ...use, seedFund: true })).toBe("Seed Fund");
    expect(
      intendedUseLabel({ ...use, fundableProjectId: "seed_fund\t" }),
    ).toBe("Seed Fund");
    expect(
      intendedUseLabel({ ...use, entityName: null, intendedUsage: null }),
    ).toBeNull();
  });

  it("lists only what is recorded", () => {
    const none = {
      regionalRestrictionType: "unrestricted",
      otherRestrictionType: "unrestricted",
      timeRestrictionType: "unrestricted",
      schoolName: null,
      regionNames: [],
      spendingStart: null,
      spendingEnd: null,
      restrictionDescription: null,
      purposeVerbatim: null,
      notes: null,
    };
    expect(restrictionLines(none)).toEqual([]);
    expect(
      restrictionLines({
        ...none,
        regionalRestrictionType: "donor_restricted",
        timeRestrictionType: "donor_restricted",
        regionNames: ["Minnesota"],
        spendingEnd: "2027-06-30",
        restrictionDescription: "Grants to schools only",
        notes: "Second of two years",
      }),
    ).toEqual([
      "Geography: Minnesota (donor-restricted)",
      "Year: spend by Jun 30, 2027 (donor-restricted)",
      "Other: Grants to schools only",
      "Notes: Second of two years",
    ]);
  });
});
