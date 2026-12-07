import {
  runConferenceResearchN8nTick,
  type ConferenceResearchIntegrationTickResult,
} from "./conferenceResearchN8n";
import { logger } from "./logger";

const STARTUP_DELAY_MS = 60_000;
const DRAIN_INTERVAL_MS = 6 * 60 * 60_000;
const BETWEEN_STEPS_DELAY_MS = 15_000;
const MAX_STEPS_PER_DRAIN = 25;

type SchedulerLogger = Pick<typeof logger, "error" | "info">;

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
      try {
        result = await dependencies.runTick();
      } catch {
        // Do not log an exception object: it may contain provider or research
        // context. The next cadence safely retries from durable queue state.
        dependencies.logger.error(
          { step },
          "Conference research production drain step failed",
        );
        return;
      }

      if (result.status === "busy") return;

      if (result.alertRequired) {
        dependencies.logger.error(
          { step, ...countFields(result) },
          "Conference research production drain requires attention",
        );
        return;
      }

      if (!result.hasMore) return;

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
