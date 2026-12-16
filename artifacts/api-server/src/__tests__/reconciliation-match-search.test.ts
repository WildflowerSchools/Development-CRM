import { describe, expect, it } from "vitest";
import { deriveGroup, type MatchGroup, type MatchMember } from "../lib/reconciliationMatchGroups";
import { groupNeeds, searchForMatch, simulateMerge } from "../lib/reconciliationMatchSearch";
import { financeReasonFor } from "../lib/reconciliationFixes";
import { chiefToolsForRole } from "../lib/chiefOfStaffToolAccess";

function member(sourceType: MatchMember["sourceType"], sourceId: string, amount: number, occurredOn: string, feeAmount = 0): MatchMember {
  return {
    sourceType, sourceId, amount, occurredOn, label: sourceId, offBooks: false, feeAmount, refundAmount: 0,
    coding: { entityId: null, objectCode: null, revenueLocation: null, revenueClass: null },
  };
}

function group(id: string, members: MatchMember[], explicit = false): MatchGroup {
  const adjustments = { fees: 0, explainedBankPortions: 0 };
  const { totals, derived } = deriveGroup(members, adjustments, null, false);
  return { id, explicit, note: null, notFundraisingReason: null, needsReview: false, members, adjustments, totals, derived };
}

describe("reconciliation match search", () => {
  const bank = group("implicit:bank_transaction:b1", [member("bank_transaction", "b1", 300, "2026-03-10")]);
  const giftA = group("implicit:gift:g1", [member("gift", "g1", 200, "2026-03-05")]);
  const giftB = group("implicit:gift:g2", [member("gift", "g2", 100, "2026-03-07")]);
  const giftExact = group("implicit:gift:g3", [member("gift", "g3", 300, "2026-03-09")]);
  const farGift = group("implicit:gift:g4", [member("gift", "g4", 300, "2025-01-01")]);

  it("names the side and amount a bank-only group is missing", () => {
    expect(groupNeeds(bank)).toEqual(expect.arrayContaining([
      { side: "gift", amount: 300 },
      { side: "quickbooks", amount: 300 },
    ]));
  });

  it("ranks an exact nearby gift first and skips ones outside the window", () => {
    const { candidates } = searchForMatch(bank, [bank, giftA, giftB, giftExact, farGift]);
    expect(candidates[0]).toMatchObject({ kind: "exact", groupIds: ["implicit:gift:g3"], resultingStatus: "not_booked" });
    expect(candidates.some((c) => c.groupIds.includes("implicit:gift:g4"))).toBe(false);
  });

  it("finds a gift split across two records", () => {
    const { candidates } = searchForMatch(bank, [bank, giftA, giftB]);
    expect(candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "combination", groupIds: ["implicit:gift:g2", "implicit:gift:g1"] }),
    ]));
  });

  it("points a gift at a larger deposit it may be buried in", () => {
    const lonelyGift = group("implicit:gift:g9", [member("gift", "g9", 120, "2026-03-08")]);
    const { candidates } = searchForMatch(lonelyGift, [lonelyGift, bank]);
    expect(candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "bulk_deposit", groupIds: ["implicit:bank_transaction:b1"] }),
    ]));
  });

  it("nets Stripe fees when simulating a merge", () => {
    const payoutBank = group("implicit:bank_transaction:b2", [member("bank_transaction", "b2", 97, "2026-03-10")]);
    const charge = group("implicit:stripe_charge:c1", [member("stripe_charge", "c1", 100, "2026-03-08", 3)]);
    const gift = group("implicit:gift:g5", [member("gift", "g5", 100, "2026-03-08")]);
    const qbo = group("implicit:qbo_record:q1", [member("qbo_record", "q1", 100, "2026-03-10")]);
    expect(simulateMerge([payoutBank, charge, gift, qbo]).derived.status).toBe("balanced");
  });
});

describe("reconciliation permissions", () => {
  it("keeps QuickBooks-side changes finance-only and CRM matching open", () => {
    expect(financeReasonFor({ type: "add_member", groupId: "g", sourceType: "gift", sourceId: "x", moveFromCurrentGroup: false }, false)).toBeNull();
    expect(financeReasonFor({ type: "add_member", groupId: "g", sourceType: "qbo_record", sourceId: "x", moveFromCurrentGroup: false }, true)).toMatch(/QuickBooks/);
    expect(financeReasonFor({ type: "add_adjustment", groupId: "g", kind: "portal_fee", amount: "5.00", source: "benevity_report" }, false)).toMatch(/Fee/);
    expect(financeReasonFor({ type: "add_adjustment", groupId: "g", kind: "not_fundraising_portion", amount: "5.00", source: "manual", note: "loan" }, false)).toBeNull();
  });

  it("lists reconciliation tools for every connector role", () => {
    for (const role of ["admin", "team_member", "finance"] as const) {
      expect(chiefToolsForRole(role).map((t) => t.name)).toEqual(expect.arrayContaining([
        "reconciliation_status", "search_reconciliation_matches", "propose_reconciliation_fixes", "apply_reconciliation_fixes",
      ]));
    }
  });
});
