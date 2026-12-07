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

  it("contains step errors and releases the in-process drain guard", async () => {
    const deps = dependencies([]);
    deps.runTick.mockRejectedValueOnce(new Error("provider detail must not log"));
    await expect(runConferenceResearchProductionDrain(deps)).resolves.toBeUndefined();
    expect(logs.error).toHaveBeenCalledWith(
      { step: 1 },
      expect.stringContaining("step failed"),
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
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    startConferenceResearchProductionScheduler();
    expect(setIntervalSpy).not.toHaveBeenCalled();
  });

  it("installs one startup and one interval timer only in enabled production", () => {
    vi.useFakeTimers();
    const originalNodeEnv = process.env.NODE_ENV;
    const originalSetting = process.env.CONFERENCE_RESEARCH_IN_APP_SCHEDULER;
    process.env.NODE_ENV = "production";
    delete process.env.CONFERENCE_RESEARCH_IN_APP_SCHEDULER;
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");

    startConferenceResearchProductionScheduler();

    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 60_000);
    expect(setIntervalSpy).toHaveBeenCalledWith(
      expect.any(Function),
      6 * 60 * 60_000,
    );
    startConferenceResearchProductionScheduler();
    expect(setTimeoutSpy).toHaveBeenCalledOnce();
    expect(setIntervalSpy).toHaveBeenCalledOnce();

    stopConferenceResearchProductionScheduler();
    process.env.NODE_ENV = originalNodeEnv;
    if (originalSetting === undefined) {
      delete process.env.CONFERENCE_RESEARCH_IN_APP_SCHEDULER;
    } else {
      process.env.CONFERENCE_RESEARCH_IN_APP_SCHEDULER = originalSetting;
    }
  });
});
