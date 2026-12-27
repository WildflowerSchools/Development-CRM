import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const MINUTE = 60_000;
let jobs: typeof import("./backgroundJobs");

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  jobs = await import("./backgroundJobs");
});
afterEach(() => vi.useRealTimers());

describe("background jobs", () => {
  it("runs a job on wake-up only once its interval has passed", async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    jobs.registerBackgroundJob({ name: "sync", everyMs: 30 * MINUTE, run });

    expect((await jobs.runDueBackgroundJobs(1_000)).succeeded).toEqual(["sync"]);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect((await jobs.runDueBackgroundJobs(1_000)).succeeded).toEqual([]);
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    await jobs.runDueBackgroundJobs(1_000);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("retries on the next wake-up a job that failed on its own timer", async () => {
    const run = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("connection timeout"))
      .mockResolvedValue(undefined);
    jobs.scheduleBackgroundJob({ name: "sync", everyMs: 30 * MINUTE, run });
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(run).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(MINUTE);
    expect((await jobs.runDueBackgroundJobs(1_000)).succeeded).toEqual(["sync"]);
  });

  it("reports a failure without stopping the other jobs", async () => {
    jobs.registerBackgroundJob({
      name: "bad",
      everyMs: 1_000,
      run: () => Promise.reject(new Error("no")),
    });
    jobs.registerBackgroundJob({
      name: "good",
      everyMs: 2_000,
      run: () => Promise.resolve(),
    });
    expect(await jobs.runDueBackgroundJobs(1_000)).toEqual({
      succeeded: ["good"],
      failed: ["bad"],
      unfinished: [],
    });
  });

  it("answers when time is up, leaves the long job running and joins it later", async () => {
    let finish = () => {};
    const long = vi.fn(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    jobs.registerBackgroundJob({ name: "long", everyMs: MINUTE, run: long });

    const first = jobs.runDueBackgroundJobs(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await first).unfinished).toEqual(["long"]);

    const second = jobs.runDueBackgroundJobs(1_000);
    finish();
    expect((await second).succeeded).toEqual(["long"]);
    expect(long).toHaveBeenCalledTimes(1);
  });

  it("runs at most three jobs side by side", async () => {
    let active = 0;
    let most = 0;
    for (let i = 0; i < 7; i++) {
      jobs.registerBackgroundJob({
        name: `job-${i}`,
        everyMs: MINUTE,
        run: async () => {
          most = Math.max(most, ++active);
          await new Promise((resolve) => setTimeout(resolve, 10));
          active--;
        },
      });
    }
    const wake = jobs.runDueBackgroundJobs(MINUTE);
    await vi.advanceTimersByTimeAsync(100);
    expect((await wake).succeeded).toHaveLength(7);
    expect(most).toBe(3);
  });
});
