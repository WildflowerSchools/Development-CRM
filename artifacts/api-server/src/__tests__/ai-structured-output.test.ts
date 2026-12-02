import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
const warn = vi.hoisted(() => vi.fn());
vi.mock("../lib/logger", () => ({ logger: { warn } }));
vi.mock("@workspace/integrations-anthropic-ai", () => ({ withRateLimitRetry: (fn: () => unknown) => fn() }));
vi.mock("../lib/aiConcurrency", () => ({ aiProposalLimit: (fn: () => unknown) => fn() }));
import { parseAIJSON, validatedAIReply } from "../lib/aiStructuredOutput";
import { MEETING_AI_UNAVAILABLE } from "../lib/meetingAI";

const schema = z.object({ proposals: z.array(z.object({ title: z.string() }).strict()) }).strict();
const reply = (text: string) => ({ content: [{ type: "text", text }] });
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

describe("shared validated AI output", () => {
  it("retries schema-invalid output, never silently accepting invalid fields", async () => {
    const request = vi.fn().mockResolvedValueOnce(reply('{"proposals":[{"title":42}]}'))
      .mockResolvedValueOnce(reply('{"proposals":[{"title":"Valid proposal"}]}'));
    await expect(validatedAIReply("test", request, text => parseAIJSON(text, schema), "request-123"))
      .resolves.toEqual({ proposals: [{ title: "Valid proposal" }] });
    expect(request).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({
      stage: "schema_validation", httpStatus: 200, attempt: 1, requestId: "request-123", durationMs: expect.any(Number),
    }), "structured AI attempt failed");
  });
  it("classifies SDK SyntaxError separately from model JSON parsing, without logging private payloads", async () => {
    const request = vi.fn().mockRejectedValueOnce(new SyntaxError("SECRET provider reply"))
      .mockResolvedValueOnce(reply("SECRET notes and email"));
    await expect(validatedAIReply("test", request, text => parseAIJSON(text, schema))).rejects.toThrow(MEETING_AI_UNAVAILABLE);
    expect(warn.mock.calls.map(c => c[0].stage)).toContain("response_parse");
    expect(warn.mock.calls.map(c => c[0].stage)).toContain("proposal_json_parse");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("SECRET");
  });
  it("doesn't retry an auth failure and logs only its HTTP status", async () => {
    const request = vi.fn().mockRejectedValue(Object.assign(new Error("SECRET access token"), { status: 401 }));
    await expect(validatedAIReply("test", request, text => parseAIJSON(text, schema))).rejects.toThrow(MEETING_AI_UNAVAILABLE);
    expect(request).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ stage: "auth", httpStatus: 401, attempt: 1 }), expect.any(String));
    expect(JSON.stringify(warn.mock.calls)).not.toContain("SECRET");
  });
  it("shares the original deadline across parsing retry rather than starting another 25 seconds", async () => {
    vi.useFakeTimers();
    const request = vi.fn()
      .mockImplementationOnce(async () => {
        await new Promise(resolve => setTimeout(resolve, 20_000));
        return reply("invalid JSON");
      })
      .mockImplementationOnce((signal: AbortSignal) => new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })));
    const pending = validatedAIReply("test", request, text => parseAIJSON(text, schema));
    const failure = expect(pending).rejects.toThrow(MEETING_AI_UNAVAILABLE);
    await vi.advanceTimersByTimeAsync(25_000);
    await failure;
    expect(request).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({
      stage: "timeout", attempt: 2, durationMs: 25_000,
    }), "meeting AI request failed");
  });
});
