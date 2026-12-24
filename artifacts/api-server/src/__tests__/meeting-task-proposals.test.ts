import { describe, it, expect, vi, afterEach } from "vitest";
const create = vi.hoisted(() => vi.fn());
vi.mock("@workspace/integrations-anthropic-ai", () => ({
  anthropic: { messages: { create } },
  withRateLimitRetry: (fn: () => unknown) => fn(),
}));
vi.mock("../lib/aiConcurrency", () => ({
  aiProposalLimit: (fn: () => unknown) => fn(),
}));
import {
  groundedMeetingProposals,
  generateMeetingNextSteps,
} from "../lib/generateMeetingNextSteps";
afterEach(() => create.mockReset());
describe("explicit meeting task proposals", () => {
  it("rejects invented evidence and repeated titles, retaining valid dates only", () => {
    expect(
      groundedMeetingProposals(
        {
          proposals: [
            {
              title: "Send budget",
              evidence: "I need to send the budget",
              dueDate: "2026-10-20",
            },
            { title: "Send budget!", evidence: "I need to send the budget" },
            { title: "Organize a gala", evidence: "We should organize a gala" },
            {
              title: "Call Robin",
              evidence: "I will call Robin",
              dueDate: "2026-02-30",
            },
          ],
        },
        "I need to send the budget. I will call Robin.",
      ),
    ).toEqual([
      { title: "Send budget", description: null, dueDate: "2026-10-20" },
      { title: "Call Robin", description: null, dueDate: null },
    ]);
  });
  it("accepts zero proposals rather than manufacturing follow-ups", async () => {
    create.mockResolvedValue({
      content: [{ type: "text", text: '{"proposals":[]}' }],
    });
    expect(
      await generateMeetingNextSteps(
        "We discussed the school and her interests.",
      ),
    ).toEqual([]);
    expect(create.mock.calls[0][0].system).toContain("Return zero proposals");
  });
  it("uses the shared CRM provider without requiring OpenAI config", async () => {
    create.mockResolvedValue({
      content: [
        {
          type: "text",
          text: '{"proposals":[{"title":"Send budget","evidence":"I need to send the budget"}]}',
        },
      ],
    });
    expect(
      await generateMeetingNextSteps("I need to send the budget."),
    ).toHaveLength(1);
    expect(create.mock.calls[0][1]).toMatchObject({ timeout: 25_000, maxRetries: 0, signal: expect.any(AbortSignal) });
  });
  it("gives Process notes a longer deadline than the short task list", async () => {
    create.mockResolvedValue({ content: [{ type: "text", text: '{"proposals":[]}' }] });
    await generateMeetingNextSteps("I need to send the budget.", "", {
      profiles: [], team: [], meetingOwnerId: "host", recipients: [], afterMeeting: false,
    });
    expect(create.mock.calls[0][1]).toMatchObject({ timeout: 120_000, maxRetries: 0 });
  });
  it("accepts null for fields that do not apply without a second generation", async () => {
    create.mockResolvedValue({ content: [{ type: "text", text: JSON.stringify({ proposals: [{
      kind: "task", title: "Send budget", evidence: "I need to send the budget", assigneeUserId: null, dueDate: null,
      description: null, targetId: null, field: null, newValue: null, answer: null, subject: null, body: null, requiresInformation: null,
    }] }) }] });
    expect(await generateMeetingNextSteps("I need to send the budget.", "", {
      profiles: [], team: [], meetingOwnerId: "host", recipients: [], afterMeeting: false,
    })).toMatchObject([{ kind: "task", title: "Send budget" }]);
    expect(create).toHaveBeenCalledOnce();
  });
  it("still rejects a proposal that is missing a required field", async () => {
    create.mockResolvedValue({ content: [{ type: "text", text: JSON.stringify({ proposals: [{
      kind: "answer", title: "Answer", evidence: "I need to send the budget", answer: null, answerEvidence: null,
    }] }) }] });
    await expect(generateMeetingNextSteps("I need to send the budget.", "", {
      profiles: [], team: [], meetingOwnerId: "host", recipients: [], afterMeeting: false,
    })).rejects.toThrow("Meeting processing is unavailable");
    expect(create).toHaveBeenCalledTimes(2);
  });
  it("retries truncated JSON once and then returns the clear failure", async () => {
    create.mockResolvedValue({ stop_reason: "max_tokens", content: [{ type: "text", text: '{"proposals":[' }] });
    await expect(generateMeetingNextSteps("I need to send the budget.")).rejects.toThrow("Meeting processing is unavailable");
    expect(create).toHaveBeenCalledTimes(2);
  });
  it("reports malformed provider output as a retryable failure", async () => {
    create.mockResolvedValue({
      content: [{ type: "text", text: '{"tasks":[]}' }],
    });
    await expect(
      generateMeetingNextSteps("I need to send the budget."),
    ).rejects.toThrow("Your unsaved notes are unchanged");
  });
  it("retries malformed JSON once, then accepts only validated fields", async () => {
    create.mockResolvedValueOnce({ content: [{ type: "text", text: '{"proposals":[' }] })
      .mockResolvedValueOnce({ content: [{ type: "text", text: '{"proposals":[{"title":"Send budget","evidence":"I need to send the budget"}]}' }] });
    expect(await generateMeetingNextSteps("I need to send the budget.")).toHaveLength(1);
    expect(create).toHaveBeenCalledTimes(2);
  });
  it("does not silently turn schema-invalid proposals into empty success", async () => {
    create.mockResolvedValue({ content: [{ type: "text", text: '{"proposals":[{"title":42,"evidence":"I need to send the budget"}]}' }] });
    await expect(generateMeetingNextSteps("I need to send the budget.")).rejects.toThrow("Meeting processing is unavailable");
    expect(create).toHaveBeenCalledTimes(2);
  });
});
