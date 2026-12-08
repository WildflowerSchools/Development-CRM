import { afterEach, describe, expect, it, vi } from "vitest";

const logs = vi.hoisted(() => ({
  error: vi.fn(),
  info: vi.fn(),
}));

vi.mock("./logger", () => ({ logger: logs }));

import {
  runConferenceResearchProductionDrain,
  shouldStartConferenceResearchProductionScheduler,
  startConferenceResearchProductionScheduler,
  stopConferenceResearchProductionScheduler,
} from "./conferenceResearchProductionScheduler";
import type { ConferenceResearchIntegrationTickResult } from "./conferenceResearchN8n";
import { ConferenceResearchSchemaNotReadyError } from "./conferenceResearchWorker";

function result(
  overrides: Partial<ConferenceResearchIntegrationTickResult> = {},
): ConferenceResearchIntegrationTickResult {
  return {
    status: "idle",
    hasMore: false,
    alertRequired: false,
    eventsScanned: 0,
    windowsDue: 0,
    enqueueFailures: 0,
    contextInvalidated: 0,
    staleRequeued: 0,
    staleExhausted: 0,
    jobsAttempted: 0,
    completed: 0,
    retrying: 0,
    failed: 0,
    skipped: 0,
    ...overrides,
  };
}

function dependencies(results: Array<ConferenceResearchIntegrationTickResult>) {
  return {
    runTick: vi.fn(async () => results.shift() ?? result()),
    sleep: vi.fn(async () => {}),
    logger: logs,
  };
}

afterEach(() => {
  stopConferenceResearchProductionScheduler();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("conference research production scheduler", () => {
  it("stops after an idle result", async () => {
    const deps = dependencies([result()]);
    await runConferenceResearchProductionDrain(deps);
    expect(deps.runTick).toHaveBeenCalledOnce();
    expect(deps.sleep).not.toHaveBeenCalled();
    expect(logs.info).toHaveBeenCalledWith(
      { steps: 1, finalStatus: "idle" },
      expect.stringContaining("completed"),
    );
  });

  it("waits and continues while the queue has more work", async () => {
    const deps = dependencies([
      result({ status: "processed", hasMore: true, jobsAttempted: 1 }),
      result(),
    ]);
    await runConferenceResearchProductionDrain(deps);
    expect(deps.runTick).toHaveBeenCalledTimes(2);
    expect(deps.sleep).toHaveBeenCalledWith(15_000);
  });

  it("stops and logs counts when attention is required", async () => {
    const deps = dependencies([
      result({ alertRequired: true, eventsScanned: 3, failed: 1 }),
    ]);
    await runConferenceResearchProductionDrain(deps);
    expect(deps.runTick).toHaveBeenCalledOnce();
    expect(logs.error).toHaveBeenCalledWith(
      expect.objectContaining({ eventsScanned: 3, failed: 1 }),
      expect.stringContaining("requires attention"),
    );
  });

  it("stops quietly when another caller owns the advisory lock", async () => {
    const deps = dependencies([result({ status: "busy", hasMore: true })]);
    await runConferenceResearchProductionDrain(deps);
    expect(deps.runTick).toHaveBeenCalledOnce();
    expect(logs.error).not.toHaveBeenCalled();
  });

  it("caps a drain at 25 steps and logs counts", async () => {
    const deps = dependencies(
      Array.from({ length: 25 }, () =>
        result({ status: "processed", hasMore: true, jobsAttempted: 1 }),
      ),
    );
    await runConferenceResearchProductionDrain(deps);
    expect(deps.runTick).toHaveBeenCalledTimes(25);
    expect(deps.sleep).toHaveBeenCalledTimes(24);
    expect(logs.error).toHaveBeenCalledWith(
      expect.objectContaining({ steps: 25 }),
      expect.stringContaining("step cap"),
    );
  });

  it("retries one database connection failure and completes", async () => {
    const deps = dependencies([]);
    const error = Object.assign(new Error("Connection terminated due to connection timeout"), {
      code: "ETIMEDOUT",
    });
    deps.runTick
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(result());
    await expect(runConferenceResearchProductionDrain(deps)).resolves.toBeUndefined();
    expect(logs.error).toHaveBeenCalledWith(
      {
        step: 1,
        attempt: 1,
        category: "db_connect",
        errorName: "Error",
        code: "ETIMEDOUT",
      },
      expect.stringContaining("retrying"),
    );
    expect(deps.sleep).toHaveBeenCalledWith(60_000);
    expect(deps.runTick).toHaveBeenCalledTimes(2);

    expect(logs.info).toHaveBeenCalledWith(
      { steps: 1, finalStatus: "idle" },
      expect.stringContaining("completed"),
    );
  });

  it("stops after the second database connection failure", async () => {
    const deps = dependencies([]);
    deps.runTick.mockRejectedValue(
      new Error("Connection terminated due to connection timeout"),
    );
    await runConferenceResearchProductionDrain(deps);
    expect(deps.runTick).toHaveBeenCalledTimes(2);
    expect(deps.sleep).toHaveBeenCalledWith(60_000);
    expect(logs.error).toHaveBeenLastCalledWith(
      expect.objectContaining({
        step: 1,
        attempt: 2,
        category: "db_connect",
        errorName: "Error",
      }),
      "Conference research production drain step failed",
    );
  });

  it("logs schema readiness failures without retrying", async () => {
    const deps = dependencies([]);
    deps.runTick.mockRejectedValueOnce(new ConferenceResearchSchemaNotReadyError());
    await runConferenceResearchProductionDrain(deps);
    expect(deps.runTick).toHaveBeenCalledOnce();
    expect(deps.sleep).not.toHaveBeenCalled();
    expect(logs.error).toHaveBeenCalledWith(
      {
        step: 1,
        attempt: 1,
        category: "schema_not_ready",
        errorName: "ConferenceResearchSchemaNotReadyError",
      },
      "Conference research production drain step failed",
    );
  });

  it("logs unexpected failures without error details or retrying", async () => {
    const deps = dependencies([]);
    deps.runTick.mockRejectedValueOnce(new Error("provider detail must not log"));
    await runConferenceResearchProductionDrain(deps);
    expect(deps.runTick).toHaveBeenCalledOnce();
    expect(deps.sleep).not.toHaveBeenCalled();
    expect(logs.error).toHaveBeenCalledWith(
      {
        step: 1,
        attempt: 1,
        category: "unexpected",
        errorName: "Error",
      },
      "Conference research production drain step failed",
    );

    const retry = dependencies([result()]);
    await runConferenceResearchProductionDrain(retry);
    expect(retry.runTick).toHaveBeenCalledOnce();
  });

  it("does not overlap drains in one process", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deps = {
      runTick: vi.fn(async () => {
        await pending;
        return result();
      }),
      sleep: vi.fn(async () => {}),
      logger: logs,
    };
    const first = runConferenceResearchProductionDrain(deps);
    await Promise.resolve();
    await runConferenceResearchProductionDrain(deps);
    expect(deps.runTick).toHaveBeenCalledOnce();
    release();
    await first;
  });

  it("starts only in production unless the kill switch is off", () => {
    expect(shouldStartConferenceResearchProductionScheduler("production")).toBe(true);
    expect(shouldStartConferenceResearchProductionScheduler("development")).toBe(false);
    expect(
      shouldStartConferenceResearchProductionScheduler("production", "off"),
    ).toBe(false);
  });

  it("does not install timers outside its production gate", () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    startConferenceResearchProductionScheduler();
    expect(setTimeoutSpy).not.toHaveBeenCalled();
  });

  it("uses a jittered startup delay and schedules the next drain after completion", async () => {
    vi.useFakeTimers();
    const originalNodeEnv = process.env.NODE_ENV;
    const originalSetting = process.env.CONFERENCE_RESEARCH_IN_APP_SCHEDULER;
    process.env.NODE_ENV = "production";
    delete process.env.CONFERENCE_RESEARCH_IN_APP_SCHEDULER;
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const drain = vi.fn(async () => {});
    const random = vi.fn()
      .mockReturnValueOnce(0.5)
      .mockReturnValueOnce(0.5);

    startConferenceResearchProductionScheduler({
      runDrain: drain,
      setTimeout,
      clearTimeout,
      random,
      logger: logs,
    });

    expect(setTimeoutSpy).toHaveBeenCalledWith(
      expect.any(Function),
      7 * 60_000 + 90_000,
    );
    await vi.advanceTimersByTimeAsync(7 * 60_000 + 90_000);
    expect(drain).toHaveBeenCalledOnce();
    expect(setTimeoutSpy).toHaveBeenLastCalledWith(
      expect.any(Function),
      6 * 60 * 60_000 + 5 * 60_000,
    );

    startConferenceResearchProductionScheduler();
    expect(setTimeoutSpy).toHaveBeenCalledTimes(2);

    stopConferenceResearchProductionScheduler();
    process.env.NODE_ENV = originalNodeEnv;
    if (originalSetting === undefined) {
      delete process.env.CONFERENCE_RESEARCH_IN_APP_SCHEDULER;
    } else {
      process.env.CONFERENCE_RESEARCH_IN_APP_SCHEDULER = originalSetting;
    }
  });
});
