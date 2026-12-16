import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  NewsletterInsightDetail,
  isSafeExternalUrl,
  newsletterInsightAcceptVariables,
  newsletterInsightDismissVariables,
  newsletterInsightPayload,
  sortNewsletterInsightsBySentAt,
} from "./email-intelligence";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const insight = (sourceUrl: string | null = "https://example.org/source") => ({
  kind: "newsletter_insight",
  payload: {
    headline: "Federal preschool funding update",
    summary: "A new federal proposal could expand early childhood funding.",
    whyItMatters: "It could affect Montessori access and public funding.",
    topic: "federal_funding",
    sourceUrl,
    sender: "EdWeek <news@edweek.org>",
    subject: "Weekly briefing",
    sentAt: "2026-12-14T12:00:00.000Z",
    sourceGmailIds: [{ mailboxUserId: "user_1", gmailMessageId: "gmail_1" }],
    matchedOrganizations: [{ id: "org_1", name: "Example Foundation" }],
    matchedPeople: [{ id: "person_1", name: "Maya Nguyen" }],
  },
});

describe("Newsletter insights review UI", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it("renders the insight fields and matched CRM links as plain text", async () => {
    await act(async () => root.render(<NewsletterInsightDetail proposal={insight()} />));
    expect(host.textContent).toContain("Federal preschool funding update");
    expect(host.textContent).toContain("Why it matters:");
    expect(host.textContent).toContain("EdWeek <news@edweek.org>");
    expect(host.querySelector('a[href="/funding-entities/org_1"]')).not.toBeNull();
    expect(host.querySelector('a[href="/individuals/person_1"]')).not.toBeNull();
    const source = host.querySelector<HTMLAnchorElement>(
      '[data-testid="link-newsletter-insight-source"]',
    );
    expect(source?.href).toBe("https://example.org/source");
    expect(source?.target).toBe("_blank");
    expect(source?.rel).toContain("noopener");
    expect(source?.rel).toContain("noreferrer");
  });

  it("does not link unsafe source URLs", async () => {
    await act(async () =>
      root.render(<NewsletterInsightDetail proposal={insight("javascript:alert(1)")} />),
    );
    expect(host.querySelector('[data-testid="link-newsletter-insight-source"]')).toBeNull();
    expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeExternalUrl("https://example.org")).toBe(true);
  });

  it("uses ordinary acknowledge and dismiss mutations with no proposed actions", () => {
    expect(newsletterInsightAcceptVariables("proposal_1")).toEqual({
      id: "proposal_1",
      data: {},
    });
    expect(newsletterInsightDismissVariables("proposal_1")).toEqual({
      id: "proposal_1",
      data: {},
    });
  });

  it("sorts newest sent mail first", () => {
    expect(
      sortNewsletterInsightsBySentAt([
        {
          id: "old",
          ...insight(),
          emailSentAt: "2026-12-01T12:00:00Z",
        },
        { id: "new", ...insight(), emailSentAt: "2026-12-14T12:00:00Z" },
      ]).map((proposal) => proposal.id),
    ).toEqual(["new", "old"]);
    expect(newsletterInsightPayload(insight())?.headline).toBe(
      "Federal preschool funding update",
    );
  });
});
