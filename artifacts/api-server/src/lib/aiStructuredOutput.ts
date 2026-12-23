import { z } from "zod";
import { logger } from "./logger";
import { MEETING_AI_TIMEOUT_MS, withMeetingAI } from "./meetingAI";
import { AIOutputError, aiFailureFields, type AIStage } from "./aiDiagnostics";

export function parseAIJSON<T>(text: string, schema: z.ZodType<T>): T {
  let value: unknown;
  try {
    value = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, ""));
  } catch {
    throw new AIOutputError("proposal_json_parse");
  }
  const result = schema.safeParse(value);
  if (!result.success) throw new AIOutputError("schema_validation");
  return result.data;
}

type AIReply = { content: Array<{ type: string; text?: string }>; stop_reason?: string | null };

/** Both attempts, provider retries and queueing share ONE budget (25s by default). No DB work
 * may run in request/parse. Auth failures aren't retried; invalid output is. */
export function validatedAIReply<T>(
  operation: string,
  request: (signal: AbortSignal, attempt: number) => Promise<AIReply>,
  parse: (text: string) => T,
  requestId?: string | number,
  timeoutMs = MEETING_AI_TIMEOUT_MS,
): Promise<T> {
  const diagnostics = { requestId, attempt: 1 };
  return withMeetingAI(operation, async signal => {
    for (let attempt = 1; attempt <= 2; attempt++) {
      diagnostics.attempt = attempt;
      const startedAt = Date.now();
      let stage: AIStage = "provider";
      let responseStatus: number | null = null;
      try {
        signal.throwIfAborted();
        const response = await request(signal, attempt);
        responseStatus = 200;
        stage = "proposal_json_parse";
        if (response.stop_reason === "max_tokens") throw new AIOutputError("response_parse");
        const text = response.content.filter(b => b.type === "text").map(b => b.text ?? "").join("");
        return parse(text);
      } catch (error) {
        logger.warn({
          operation, ...diagnostics, ...aiFailureFields(error),
          httpStatus: aiFailureFields(error).httpStatus ?? responseStatus,
          stage: signal.aborted ? "timeout" : error instanceof AIOutputError || stage === "provider"
            ? aiFailureFields(error).stage : stage,
          durationMs: Date.now() - startedAt,
        }, "structured AI attempt failed");
        // SDK SyntaxError means the response body itself couldn't be parsed.
        if (signal.aborted || attempt === 2 || !(error instanceof AIOutputError || error instanceof SyntaxError)) throw error;
      }
    }
    throw new AIOutputError("response_parse");
  }, diagnostics, timeoutMs);
}
