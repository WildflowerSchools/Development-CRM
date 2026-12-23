import { withRateLimitRetry } from "@workspace/integrations-anthropic-ai";
import { aiProposalLimit } from "./aiConcurrency";
import { logger } from "./logger";
import { aiFailureFields } from "./aiDiagnostics";

// Includes queueing, retry delays and reading the provider response body.
// Two sequential voice transcription/cleanup calls still fit under the proxy limit.
export const MEETING_AI_TIMEOUT_MS = 25_000;
/** Process notes writes up to 40 proposals, several quoting whole profile fields,
 * so its reply alone can take longer than the default deadline allows. */
export const PROCESS_NOTES_TIMEOUT_MS = 120_000;
export const MEETING_AI_UNAVAILABLE = "Meeting processing is unavailable. Your unsaved notes are unchanged; try again.";

export class MeetingAIError extends Error {
  constructor() {
    super(MEETING_AI_UNAVAILABLE);
    this.name = "MeetingAIError";
  }
}

/** No DB work belongs inside this boundary. Abort the real provider operation,
 * not just its caller. Expired queued work never starts a provider request. */
export async function withMeetingAI<T>(
  operation: string,
  run: (signal: AbortSignal) => Promise<T>,
  diagnostics: { requestId?: string | number; attempt?: number } = {},
  timeoutMs = MEETING_AI_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new MeetingAIError());
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      deadline,
      aiProposalLimit(() => withRateLimitRetry(() => {
        controller.signal.throwIfAborted();
        return run(controller.signal);
      }, { retries: 1, minTimeout: 250, maxTimeout: 1_000 })),
    ]);
  } catch (error) {
    // Never log an SDK error payload: it may contain notes, prompts or credentials.
    logger.warn({
      operation, ...diagnostics, ...aiFailureFields(error),
      stage: controller.signal.aborted ? "timeout" : aiFailureFields(error).stage,
      durationMs: Date.now() - startedAt,
      timedOut: controller.signal.aborted,
      errClass: error instanceof Error ? error.constructor.name : typeof error,
    }, "meeting AI request failed");
    throw new MeetingAIError();
  } finally {
    clearTimeout(timer!);
  }
}
