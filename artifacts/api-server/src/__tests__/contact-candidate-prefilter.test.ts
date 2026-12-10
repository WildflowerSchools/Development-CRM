import { describe, expect, it } from "vitest";
import { prefilterContactCandidate } from "../lib/contactCandidatePrefilter";

const eligible = (overrides: Partial<Parameters<typeof prefilterContactCandidate>[0]> = {}) =>
  prefilterContactCandidate({
    ...overrides,
    sender: overrides.sender ?? "jane@example.org",
    headers: overrides.headers ?? {},
  });

describe("prefilterContactCandidate", () => {
  it.each([
    [{ headers: { "List-Unsubscribe": "<mailto:x@example.org>" } }, "list_header"],
    [{ headers: { "List-Id": "newsletter.example.org" } }, "list_header"],
    [{ headers: { Precedence: "bulk" } }, "bulk_precedence"],
    [{ sender: "no-reply@example.org" }, "bulk_sender"],
    [{ sender: "news@wildflowerschools.org" }, "internal_domain"],
    [{ sender: "mailer-daemon@example.org" }, "bounce"],
    [{ headers: { "Auto-Submitted": "auto-replied" } }, "auto_reply"],
    [{ subject: "Automatic reply: away", bodyText: "" }, "auto_reply"],
    [{ isSuppressed: true }, "suppressed"],
    [{ hasPendingCandidate: true }, "pending_exists"],
  ] as const)("rejects %o as %s", (input, reason) => {
    expect(eligible(input)).toEqual({ eligible: false, reason });
  });

  it("accepts a normal external individual sender", () => {
    expect(eligible()).toEqual({ eligible: true, reason: "eligible" });
  });
});
