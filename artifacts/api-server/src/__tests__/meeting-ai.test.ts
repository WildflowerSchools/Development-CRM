import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../lib/aiConcurrency", async () => {
  const { default: pLimit } = await import("p-limit");
  return { aiProposalLimit: pLimit(1) };
});
import { aiProposalLimit } from "../lib/aiConcurrency";
import { MEETING_AI_TIMEOUT_MS, MEETING_AI_UNAVAILABLE, withMeetingAI } from "../lib/meetingAI";

afterEach(() => vi.useRealTimers());

describe("bounded meeting AI requests", () => {
  it("aborts a stalled provider and releases the shared slot for another request", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const stalled = withMeetingAI("test-stall", s => {
      signal = s;
      return new Promise((_, reject) => s.addEventListener("abort", () => reject(new Error("aborted"))));
    });
    const rejected = expect(stalled).rejects.toThrow(MEETING_AI_UNAVAILABLE);
    await vi.advanceTimersByTimeAsync(MEETING_AI_TIMEOUT_MS);
    await rejected;
    expect(signal?.aborted).toBe(true);
    await expect(withMeetingAI("test-success", async () => "proposals")).resolves.toBe("proposals");
    expect(aiProposalLimit.activeCount).toBe(0);
  });

  it("honors a longer deadline for one operation", async () => {
    vi.useFakeTimers();
    const slow = withMeetingAI("test-slow", () => new Promise(resolve =>
      setTimeout(() => resolve("proposals"), MEETING_AI_TIMEOUT_MS * 2)), {}, MEETING_AI_TIMEOUT_MS * 3);
    await vi.advanceTimersByTimeAsync(MEETING_AI_TIMEOUT_MS * 2);
    await expect(slow).resolves.toBe("proposals");
  });

  it("includes queue waiting in the deadline and never starts expired queued work", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const blocker = aiProposalLimit(() => new Promise<void>(resolve => { release = resolve; }));
    await Promise.resolve();
    const provider = vi.fn(async () => "late");
    const queued = withMeetingAI("test-queued", provider);
    const rejected = expect(queued).rejects.toThrow(MEETING_AI_UNAVAILABLE);
    await vi.advanceTimersByTimeAsync(MEETING_AI_TIMEOUT_MS);
    await rejected;
    release();
    await blocker;
    await vi.runAllTimersAsync();
    expect(provider).not.toHaveBeenCalled();
    await expect(withMeetingAI("test-after-queue", async () => "ok")).resolves.toBe("ok");
  });

  it("redacts provider error payloads and clears the deadline after success", async () => {
    vi.useFakeTimers();
    await expect(withMeetingAI("test-error", async () => { throw new Error("private provider payload"); }))
      .rejects.toThrow(MEETING_AI_UNAVAILABLE);
    await expect(withMeetingAI("test-ok", async () => "ok")).resolves.toBe("ok");
    expect(vi.getTimerCount()).toBe(0);
  });
});
