import { describe, expect, it } from "vitest";
import { detectFundingSource } from "../lib/quickbooksFundingSource";

describe("QuickBooks funding-source portal recognition", () => {
  it.each(["AOGFcauses.benev settlement", "AMER ONLINE GIV receipt"])(
    "recognizes %s as an employer-match / giving-portal source",
    (memo) => {
      expect(
        detectFundingSource({
          payerName: null,
          rawReference: memo,
          qbPaymentMethod: null,
        }),
      ).toBe("employer_match");
    },
  );
});
