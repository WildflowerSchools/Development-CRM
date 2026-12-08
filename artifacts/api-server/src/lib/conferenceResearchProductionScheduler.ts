import {
  runConferenceResearchN8nTick,
  type ConferenceResearchIntegrationTickResult,
} from "./conferenceResearchN8n";
import { ConferenceResearchSchemaNotReadyError } from "./conferenceResearchWorker";
import { logger } from "./logger";

const STARTUP_DELAY_MS = 60_000;
const DRAIN_INTERVAL_MS = 6 * 60 * 60_000;
const BETWEEN_STEPS_DELAY_MS = 15_000;
const DB_CONNECT_RETRY_DELAY_MS = 60_000;
const MAX_STEPS_PER_DRAIN = 25;

type SchedulerLogger = Pick<typeof logger, "error" | "info">;
type DrainErrorCategory = "db_connect" | "schema_not_ready" | "unexpected";

interface SchedulerDependencies {
  runTick: () => Promise<ConferenceResearchIntegrationTickResult>;
  sleep: (ms: number) => Promise<void>;
  logger: SchedulerLogger;
}

const productionDependencies: SchedulerDependencies = {
  runTick: runConferenceResearchN8nTick,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  logger,
};

let interval: NodeJS.Timeout | null = null;
let startupTimer: NodeJS.Timeout | null = null;
let drainRunning = false;

function countFields(result: ConferenceResearchIntegrationTickResult) {
  return {
    eventsScanned: result.eventsScanned,
    windowsDue: result.windowsDue,
    enqueueFailures: result.enqueueFailures,
    contextInvalidated: result.contextInvalidated,
    staleRequeued: result.staleRequeued,
    staleExhausted: result.staleExhausted,
    jobsAttempted: result.jobsAttempted,
    completed: result.completed,
    retrying: result.retrying,
    failed: result.failed,
    skipped: result.skipped,
  };
}

function errorDetails(error: unknown): {
  category: DrainErrorCategory;
  errorName: string;
  code?: string;
} {
  const errorName = error instanceof Error
    ? error.constructor.name
    : typeof error;
  if (error instanceof ConferenceResearchSchemaNotReadyError) {
    return { category: "schema_not_ready", errorName };
  }

  let current: unknown = error;
  let code: string | undefined;
  let databaseConnectionFailure = false;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current !== "object") break;
    const candidate = current as {
      cause?: unknown;
      code?: unknown;
      message?: unknown;
    };
    if (typeof candidate.code === "string" && !code) {
      code = candidate.code;
    }
    const message = typeof candidate.message === "string"
      ? candidate.message.toLowerCase()
      : "";
    if (
      ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH"]
        .includes(typeof candidate.code === "string" ? candidate.code.toUpperCase() : "")
      || /connection (?:terminated|refused|timeout)|timeout acquiring client|pool.*(?:full|timeout)/.test(message)
    ) {
      databaseConnectionFailure = true;
    }
    current = candidate.cause;
  }

  return {
    category: databaseConnectionFailure ? "db_connect" : "unexpected",
    errorName,
    ...(code ? { code } : {}),
  };
}

function logStepFailure(
  dependencies: SchedulerDependencies,
  step: number,
  attempt: number,
  details: ReturnType<typeof errorDetails>,
  retrying: boolean,
): void {
  dependencies.logger.error(
    { step, attempt, ...details },
    retrying
      ? "Conference research production drain step failed; retrying database connection"
      : "Conference research production drain step failed",
  );
}

/**
 * Production only: one in-process drain loop. Each step owns the advisory lock
 * inside runConferenceResearchN8nTick, so this layer never owns or releases a
 * lock on a worker's behalf.
 */
export async function runConferenceResearchProductionDrain(
  dependencies: SchedulerDependencies = productionDependencies,
): Promise<void> {
  if (drainRunning) return;
  drainRunning = true;
  try {
    for (let step = 1; step <= MAX_STEPS_PER_DRAIN; step += 1) {
      let result: ConferenceResearchIntegrationTickResult;
      let attempt = 1;
      for (;;) {
        try {
          result = await dependencies.runTick();
          break;
        } catch (error) {
          // Do not log an exception object: it may contain provider or research
          // context. Only its safe category, constructor name, and code are kept.
          const details = errorDetails(error);
          const retrying = details.category === "db_connect" && attempt === 1;
          logStepFailure(
            dependencies,
            step,
            attempt,
            details,
            retrying,
          );
          if (!retrying) return;
          attempt += 1;
          await dependencies.sleep(DB_CONNECT_RETRY_DELAY_MS);
        }
      }

      if (result.status === "busy") return;

      if (result.alertRequired) {
        dependencies.logger.error(
          { step, ...countFields(result) },
          "Conference research production drain requires attention",
        );
        return;
      }

      if (!result.hasMore) {
        dependencies.logger.info(
          { steps: step, finalStatus: result.status },
          "Conference research production drain completed",
        );
        return;
      }

      if (step === MAX_STEPS_PER_DRAIN) {
        dependencies.logger.error(
          { steps: MAX_STEPS_PER_DRAIN, ...countFields(result) },
          "Conference research production drain reached its step cap",
        );
        return;
      }

      await dependencies.sleep(BETWEEN_STEPS_DELAY_MS);
    }
  } finally {
    drainRunning = false;
  }
}

export function shouldStartConferenceResearchProductionScheduler(
  nodeEnv = process.env.NODE_ENV,
  setting = process.env.CONFERENCE_RESEARCH_IN_APP_SCHEDULER,
): boolean {
  return nodeEnv === "production" && setting !== "off";
}

export function startConferenceResearchProductionScheduler(): void {
  if (!shouldStartConferenceResearchProductionScheduler()) return;
  if (interval || startupTimer) return;

  logger.info(
    {
      startupDelayMs: STARTUP_DELAY_MS,
      intervalMs: DRAIN_INTERVAL_MS,
      maxSteps: MAX_STEPS_PER_DRAIN,
    },
    "Starting in-app conference research production scheduler",
  );

  const drain = () => {
    void runConferenceResearchProductionDrain();
  };
  startupTimer = setTimeout(() => {
    startupTimer = null;
    drain();
  }, STARTUP_DELAY_MS);
  startupTimer.unref?.();
  interval = setInterval(drain, DRAIN_INTERVAL_MS);
  interval.unref?.();
}

export function stopConferenceResearchProductionScheduler(): void {
  if (startupTimer) {
    clearTimeout(startupTimer);
    startupTimer = null;
  }
  if (interval) {
    clearInterval(interval);
    interval = null;
  }
}
