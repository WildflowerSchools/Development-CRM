import { logger } from "./logger";

/**
 * Every recurring background job registers here. Two things start them:
 *
 * - an in-process timer, as in any long-running server; and
 * - `runDueBackgroundJobs`, called by the wake-up request that the
 *   "Wake background jobs" GitHub workflow sends on a schedule.
 *
 * Production is a Replit Autoscale deployment, which gives the process CPU only
 * while it is answering a request. A timer that fires in a quiet moment can't
 * even open a database connection. The wake-up request stays open while the
 * jobs run, so they get CPU. A job that failed on its timer stays due and is
 * picked up by the next wake-up.
 */
interface BackgroundJob {
  name: string;
  everyMs: number;
  /** Rejects on failure, so the job stays due. */
  run: () => Promise<unknown>;
  lastSucceededAt: number | null;
  running: Promise<boolean> | null;
}

const jobs = new Map<string, BackgroundJob>();

/** Jobs a wake-up runs side by side; each can hold several pooled connections. */
const WAKE_CONCURRENCY = 3;

type JobDefinition = Pick<BackgroundJob, "name" | "everyMs" | "run">;

/** For a job that keeps its own timer. Returns false if it is already known. */
export function registerBackgroundJob(definition: JobDefinition): boolean {
  if (jobs.has(definition.name)) return false;
  jobs.set(definition.name, {
    ...definition,
    lastSucceededAt: null,
    running: null,
  });
  return true;
}

/** False when the job is switched off or not set up in this environment. */
export function isBackgroundJobRegistered(name: string): boolean {
  return jobs.has(name);
}

export function scheduleBackgroundJob({
  firstRunAfterMs,
  ...definition
}: JobDefinition & { firstRunAfterMs?: number }): void {
  if (!registerBackgroundJob(definition)) return;
  const job = jobs.get(definition.name)!;
  if (firstRunAfterMs !== undefined) {
    setTimeout(() => void runJob(job), firstRunAfterMs).unref();
  }
  setInterval(() => void runJob(job), job.everyMs).unref();
  logger.info(
    { job: job.name, everyMs: job.everyMs },
    "Background job scheduled",
  );
}

/** Resolves to whether the run succeeded. Joins a run already in progress. */
function runJob(job: BackgroundJob): Promise<boolean> {
  job.running ??= (async () => {
    try {
      await job.run();
      job.lastSucceededAt = Date.now();
      return true;
    } catch (err) {
      logger.error({ err, job: job.name }, "Background job failed");
      return false;
    }
  })().finally(() => {
    job.running = null;
  });
  return job.running;
}

export interface WakeSummary {
  succeeded: string[];
  failed: string[];
  /** Still running, or not started yet, when the time was up. */
  unfinished: string[];
}

/** Run every due job, and wait for them for at most `maxWaitMs`. */
export async function runDueBackgroundJobs(
  maxWaitMs: number,
): Promise<WakeSummary> {
  const startedAt = Date.now();
  const due = [...jobs.values()]
    .filter(
      (job) =>
        job.running !== null ||
        job.lastSucceededAt === null ||
        startedAt - job.lastSucceededAt >= job.everyMs,
    )
    // Frequent jobs are short; start them ahead of the long nightly ones.
    .sort((a, b) => a.everyMs - b.everyMs);

  const outcomes = new Map<string, boolean>();
  const queue = [...due];
  let timeUp = false;
  const work = async () => {
    for (let job = queue.shift(); job && !timeUp; job = queue.shift()) {
      outcomes.set(job.name, await runJob(job));
    }
  };
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.all(Array.from({ length: WAKE_CONCURRENCY }, work)),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, maxWaitMs);
    }),
  ]);
  timeUp = true;
  clearTimeout(timer);

  const names = (outcome: boolean | undefined) =>
    due.map((job) => job.name).filter((name) => outcomes.get(name) === outcome);
  return {
    succeeded: names(true),
    failed: names(false),
    unfinished: names(undefined),
  };
}
