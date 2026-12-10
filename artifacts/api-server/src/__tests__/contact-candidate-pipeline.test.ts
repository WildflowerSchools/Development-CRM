import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  selectResults: [] as unknown[][],
  inserts: [] as Array<{ table: unknown; values: Record<string, unknown> }>,
  updates: [] as Array<Record<string, unknown>>,
  score: vi.fn(),
  consume: vi.fn(),
  warn: vi.fn(),
}));

function query(rows: unknown[]) {
  const promise = Promise.resolve(rows);
  return {
    where: () => ({ ...query(rows), limit: () => Promise.resolve(rows) }),
    limit: () => Promise.resolve(rows),
    then: promise.then.bind(promise),
  };
}

vi.mock("@workspace/db", () => ({
  db: {
    select: () => ({
      from: () => query(state.selectResults.shift() ?? []),
    }),
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => ({
        onConflictDoNothing: () => {
          state.inserts.push({ table, values });
          return { returning: () => Promise.resolve([{ id: "proposal_1" }]) };
        },
      }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: () => {
          state.updates.push(values);
          return Promise.resolve();
        },
      }),
    }),
  },
}));
vi.mock("../lib/emailMatcher", () => ({
  loadInternalDomains: vi.fn(async () => new Set(["wildflowerschools.org"])),
}));
vi.mock("../lib/contactCandidateScoring", () => ({
  scoreContactCandidate: state.score,
  tryConsumeScoringBudget: state.consume,
}));
vi.mock("../lib/logger", () => ({
  logger: { warn: state.warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { processUnmatchedContactCandidate } from "../lib/contactCandidatePipeline";

const score50 = {
  likelihood: 50,
  category: "program_officer_or_foundation_staff",
  suggestedFirstName: "Jane",
  suggestedLastName: "Doe",
  suggestedTitle: "Program Officer",
  suggestedOrganizationName: "Example Foundation",
  suggestedOrganizationId: null,
  rationale: "A program officer sent a direct note.",
};

function input(overrides: Partial<Parameters<typeof processUnmatchedContactCandidate>[0]> = {}) {
  return {
    mailboxUserId: "mailbox_a",
    gmailMessageId: "gmail_1",
    senderEmail: "jane@example.org",
    senderName: "Jane Doe",
    subject: "Hello",
    sentAt: new Date("2026-12-11T10:00:00Z"),
    headers: {},
    fetchContent: vi.fn(async () => ({
      bodyText: "Hello\n\nJane Doe\nProgram Officer\nExample Foundation",
      bodyHtml: null,
    })),
    ...overrides,
  };
}

function noMatches() {
  // suppression, pending candidate, stored correspondence, skipped
  // correspondence, matched email threads, meetings, active organization
  state.selectResults.push([], [], [{ count: 0 }], [{ count: 0 }], [{ count: 0 }], [{ count: 0 }], []);
}

beforeEach(() => {
  state.selectResults = [];
  state.inserts = [];
  state.updates = [];
  state.score.mockReset();
  state.consume.mockReset();
  state.warn.mockReset();
  state.consume.mockResolvedValue(true);
});

describe("unmatched contact candidate pipeline", () => {
  it("skips bulk mail without fetching or calling AI", async () => {
    state.selectResults.push([], []);
    const candidate = input({ headers: { "List-Unsubscribe": "<mailto:unsubscribe@example.org>" } });

    await processUnmatchedContactCandidate(candidate);

    expect(candidate.fetchContent).not.toHaveBeenCalled();
    expect(state.score).not.toHaveBeenCalled();
  });

  it("does not retain a score below 50", async () => {
    noMatches();
    state.score.mockResolvedValue({ ...score50, likelihood: 49 });

    await processUnmatchedContactCandidate(input());

    expect(state.score).toHaveBeenCalledOnce();
    expect(state.inserts).toHaveLength(0);
  });

  it("creates one reviewable proposal at score 50", async () => {
    noMatches();
    state.score.mockResolvedValue(score50);

    await processUnmatchedContactCandidate(input());

    expect(state.inserts).toHaveLength(1);
    expect(state.inserts[0].values.kind).toBe("contact_candidate");
    expect(state.inserts[0].values.subjectEmail).toBe("jane@example.org");
    expect((state.inserts[0].values.payload as Record<string, unknown>).likelihood).toBe(50);
  });

  it("adds a second mailbox message as evidence without another AI call", async () => {
    state.selectResults.push(
      [],
      [{
        id: "proposal_1",
        updatedAt: new Date(),
        payload: {
          sourceMessages: [{
            mailboxUserId: "mailbox_a",
            gmailMessageId: "gmail_1",
          }],
        },
      }],
    );
    const second = input({ mailboxUserId: "mailbox_b", gmailMessageId: "gmail_2" });

    await processUnmatchedContactCandidate(second);

    expect(state.score).not.toHaveBeenCalled();
    expect(state.updates).toHaveLength(1);
    expect((state.updates[0].payload as Record<string, unknown>).sourceMessages).toHaveLength(2);
  });

  it("skips a suppressed sender before fetching or scoring", async () => {
    state.selectResults.push([{ senderEmail: "jane@example.org" }], []);
    const candidate = input();

    await processUnmatchedContactCandidate(candidate);

    expect(candidate.fetchContent).not.toHaveBeenCalled();
    expect(state.score).not.toHaveBeenCalled();
  });

  it("does not score when the daily cap is exhausted", async () => {
    noMatches();
    state.consume.mockResolvedValue(false);

    await processUnmatchedContactCandidate(input());

    expect(state.score).not.toHaveBeenCalled();
    expect(state.inserts).toHaveLength(0);
  });

  it("swallows scoring failures so sync work can continue", async () => {
    noMatches();
    state.score.mockRejectedValue(new Error("provider unavailable"));

    await expect(processUnmatchedContactCandidate(input())).resolves.toBeUndefined();
    expect(state.warn).toHaveBeenCalledOnce();
  });
});
