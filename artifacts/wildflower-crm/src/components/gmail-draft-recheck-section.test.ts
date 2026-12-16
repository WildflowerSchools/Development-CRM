import { describe, expect, it } from "vitest";
import { describeDraftRecheck } from "./gmail-draft-recheck-section";
import { emailDirectionLabel } from "./email-draft-badge";

const base = {
  mailboxUserId: "user_1",
  dryRun: true,
  notConnected: false,
  currentDrafts: 4,
  messagesMarkedDraft: 2,
  skipRowsMarkedDraft: 0,
  labelChecksMarkedDraft: 1,
  draftsRetired: 5,
  draftsMarkedSent: 0,
  goneLeftUnchanged: 0,
  labelChecks: 10,
  remaining: 0,
  errors: 0,
};

describe("describeDraftRecheck", () => {
  it("speaks in the future tense for a preview and adds label-check finds", () => {
    const lines = describeDraftRecheck(base);
    expect(lines[0]).toBe("4 drafts are in this Gmail Drafts folder now.");
    expect(lines[1]).toBe("3 stored emails would be relabelled as unsent drafts.");
    expect(lines[2]).toBe("5 old or discarded draft versions would be hidden.");
    expect(lines).toHaveLength(3);
  });

  it("reports a run in the past tense with the optional lines", () => {
    const lines = describeDraftRecheck({
      ...base,
      dryRun: false,
      skipRowsMarkedDraft: 2,
      draftsMarkedSent: 1,
      goneLeftUnchanged: 3,
      remaining: 7,
      errors: 1,
    });
    expect(lines[1]).toBe(
      "3 stored emails were relabelled as unsent drafts (plus 2 unmatched headers).",
    );
    expect(lines.join("\n")).toContain("1 stored drafts were marked as sent");
    expect(lines.join("\n")).toContain("3 older \"sent\" emails are no longer in Gmail");
    expect(lines.join("\n")).toContain("7 more to check");
    expect(lines.join("\n")).toContain("1 Gmail reads failed");
  });
});

describe("emailDirectionLabel", () => {
  it("labels drafts as not sent and passes other directions through", () => {
    expect(emailDirectionLabel({ isDraft: true, direction: "sent" })).toBe("draft, not sent");
    expect(emailDirectionLabel({ isDraft: false, direction: "sent" })).toBe("sent");
    expect(emailDirectionLabel({ direction: "received" })).toBe("received");
    expect(emailDirectionLabel(null)).toBe("");
  });
});
