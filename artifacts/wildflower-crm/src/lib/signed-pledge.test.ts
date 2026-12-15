import { describe, expect, it } from "vitest";
import { isSignedPledgeRecordingEligible } from "./signed-pledge";

describe("isSignedPledgeRecordingEligible", () => {
  const openOpportunity = {
    pledgeCommittedAt: null,
    isWriteOff: false,
    archivedAt: null,
    lossType: null,
    payments: [],
  };

  it("allows the signed-pledge action for an open opportunity", () => {
    expect(isSignedPledgeRecordingEligible(openOpportunity)).toBe(true);
  });

  it.each([
    ["archived", { archivedAt: "2026-12-01T00:00:00.000Z" }],
    ["lost", { lossType: "lost" }],
    ["dormant", { lossType: "dormant" }],
    ["already a pledge", { pledgeCommittedAt: "2026-11-30" }],
    ["a write-off", { isWriteOff: true }],
    ["linked money", { payments: [{ id: "gift_1" }] }],
  ])("hides the action when the opportunity is %s", (_reason, change) => {
    expect(
      isSignedPledgeRecordingEligible({ ...openOpportunity, ...change }),
    ).toBe(false);
  });
});
