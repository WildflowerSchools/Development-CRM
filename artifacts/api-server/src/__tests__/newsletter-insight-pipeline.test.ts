import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  claimed: true,
  inserts: [] as Array<{ table: unknown; values: Record<string, unknown> }>,
  selectResults: [] as unknown[][],
  triage: vi.fn(),
  extract: vi.fn(),
  consumeTriage: vi.fn(),
  consumeExtraction: vi.fn(),
  warn: vi.fn(),
}));

function query(rows: unknown[]) {
  const promise = Promise.resolve(rows);
  return {
    where: () => query(rows),
    then: promise.then.bind(promise),
  };
}

vi.mock("@workspace/db", () => ({
  db: {
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => ({
        onConflictDoNothing: () => {
          state.inserts.push({ table, values });
          const result = {
            returning: () => Promise.resolve(state.claimed ? [{ messageIdentity: "claimed" }] : []),
            then: (resolve: (value: unknown) => unknown) => Promise.resolve().then(resolve),
          };
          return result;
        },
      }),
    }),
    select: () => ({
      from: () => query(state.selectResults.shift() ?? []),
    }),
  },
}));
vi.mock("../lib/newsletterInsightTriage", () => ({ triageNewsletter: state.triage }));
vi.mock("../lib/newsletterInsightExtraction", () => ({
  extractNewsletterInsights: state.extract,
}));
vi.mock("../lib/newsletterInsightBudget", () => ({
  tryConsumeNewsletterTriageBudget: state.consumeTriage,
  tryConsumeNewsletterExtractionBudget: state.consumeExtraction,
}));
vi.mock("../lib/logger", () => ({
  logger: { warn: state.warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  processNewsletterInsight,
  shouldQueueNewsletterInsight,
} from "../lib/newsletterInsightPipeline";

const insight = {
  headline: "Federal funding update",
  summary: "A federal program announced new early-learning funding.",
  whyItMatters: "It could affect Wildflower's policy and funding strategy.",
  topic: "federal_funding" as const,
  namedOrganizations: ["Example Foundation"],
  namedPeople: ["Jane Donor"],
  sourceUrl: "https://example.org/story",
};

function input(overrides: Partial<Parameters<typeof processNewsletterInsight>[0]> = {}) {
  return {
    mailboxUserId: "mailbox_a",
    gmailMessageId: "gmail_a",
    sender: "newsletter@example.org",
    subject: "Policy briefing",
    snippet: "A federal early learning update.",
    sentAt: new Date("2026-12-15T10:00:00Z"),
    messageIdHeader: "<same-message@example.org>",
    fetchContent: vi.fn(async () => ({ bodyText: "Full newsletter body", bodyHtml: null })),
    ...overrides,
  };
}

beforeEach(() => {
  state.claimed = true;
  state.inserts = [];
  state.selectResults = [];
  state.triage.mockReset();
  state.extract.mockReset();
  state.consumeTriage.mockReset();
  state.consumeExtraction.mockReset();
  state.warn.mockReset();
  state.consumeTriage.mockResolvedValue(true);
  state.consumeExtraction.mockResolvedValue(true);
  state.triage.mockResolvedValue({ relevant: true, topic: "federal_funding", reason: "Relevant." });
  state.extract.mockResolvedValue({ insights: [insight] });
});

describe("newsletter insight pipeline", () => {
  it("does no newsletter work for a non-bulk message", () => {
    expect(
      shouldQueueNewsletterInsight({
        isDraft: false,
        summaryOnly: false,
        received: true,
        sender: "briefing@example.org",
        headers: {},
        isGrantDigest: false,
      }),
    ).toBe(false);
  });

  it("skips a grant digest so grant-lead mining remains its only pipeline", () => {
    expect(
      shouldQueueNewsletterInsight({
        isDraft: false,
        summaryOnly: false,
        received: true,
        sender: "grants@example.org",
        headers: { "List-Id": "digest.example.org" },
        isGrantDigest: true,
      }),
    ).toBe(false);
  });

  it("processes a cross-mailbox duplicate only once", async () => {
    await processNewsletterInsight(input());
    state.claimed = false;
    await processNewsletterInsight(input({ mailboxUserId: "mailbox_b", gmailMessageId: "gmail_b" }));

    expect(state.triage).toHaveBeenCalledOnce();
    expect(state.extract).toHaveBeenCalledOnce();
  });

  it("does not fetch or extract when triage says the message is not relevant", async () => {
    state.triage.mockResolvedValue({ relevant: false, topic: "other", reason: "Not relevant." });
    const message = input();

    await processNewsletterInsight(message);

    expect(message.fetchContent).not.toHaveBeenCalled();
    expect(state.extract).not.toHaveBeenCalled();
  });

  it("creates up to three linked proposals for a relevant newsletter", async () => {
    state.extract.mockResolvedValue({ insights: [insight, { ...insight, headline: "Montessori research" }] });
    state.selectResults.push(
      [{ id: "org_1", name: "Example Foundation" }],
      [{ id: "person_1", name: "Jane Donor" }],
      [{ id: "org_1", name: "Example Foundation" }],
      [{ id: "person_1", name: "Jane Donor" }],
    );

    await processNewsletterInsight(input());

    const proposals = state.inserts.filter((entry) => entry.values.kind === "newsletter_insight");
    expect(proposals).toHaveLength(2);
    expect((proposals[0]?.values.payload as Record<string, unknown>).matchedOrganizations).toEqual([
      { id: "org_1", name: "Example Foundation" },
    ]);
    expect((proposals[0]?.values.payload as Record<string, unknown>).matchedPeople).toEqual([
      { id: "person_1", name: "Jane Donor" },
    ]);
  });

  it("skips AI when either budget is exhausted", async () => {
    state.consumeTriage.mockResolvedValue(false);
    await processNewsletterInsight(input());
    expect(state.triage).not.toHaveBeenCalled();

    state.claimed = true;
    state.consumeTriage.mockResolvedValue(true);
    state.consumeExtraction.mockResolvedValue(false);
    await processNewsletterInsight(input({ messageIdHeader: "<other@example.org>" }));
    expect(state.triage).toHaveBeenCalledOnce();
    expect(state.extract).not.toHaveBeenCalled();
  });

  it("swallows an AI failure without breaking sync work", async () => {
    state.triage.mockRejectedValue(new Error("provider unavailable"));

    await expect(processNewsletterInsight(input())).resolves.toBeUndefined();
    expect(state.warn).toHaveBeenCalledOnce();
  });
});
