import { describe, expect, it, vi } from "vitest";

vi.mock("@workspace/db", () => ({ db: {} }));
vi.mock("../lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { startRecentContactCandidateScan } from "../lib/contactCandidateScan";

describe("recent contact candidate scan", () => {
  it("does not overlap an active scan and is available again after it settles", async () => {
    const completed = { scanned: 0, queued: 0, skipped: 0, errors: 0 };
    let resolve!: (report: typeof completed) => void;
    const run = vi.fn(
      () =>
        new Promise<{ scanned: number; queued: number; skipped: number; errors: number }>(
          (done) => {
            resolve = done;
          },
        ),
    );
    expect(startRecentContactCandidateScan(run)).toBe(true);
    expect(startRecentContactCandidateScan(run)).toBe(false);
    expect(run).toHaveBeenCalledOnce();

    resolve(completed);
    await new Promise((done) => setTimeout(done, 0));

    expect(startRecentContactCandidateScan(async () => ({
      scanned: 0, queued: 0, skipped: 0, errors: 0,
    }))).toBe(true);
  });
});
