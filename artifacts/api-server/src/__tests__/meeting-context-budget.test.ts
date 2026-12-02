import { describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
const mocked = vi.hoisted(() => {
  const execute = vi.fn(async (_query: SQL) => ({ rows: [] }));
  const chain = {
    from: vi.fn().mockReturnThis(), where: vi.fn().mockReturnThis(),
    innerJoin: vi.fn().mockReturnThis(), orderBy: vi.fn().mockReturnThis(),
    limit: vi.fn(async () => []),
  };
  const select = vi.fn(() => chain);
  const transaction = vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run({ execute, select }));
  return { execute, select, transaction };
});
vi.mock("@workspace/db", () => ({
  db: { transaction: mocked.transaction, select: () => { throw new Error("Unbounded root-pool read"); } },
}));
import { meetingRelationshipContext } from "../lib/meetingAnalysis";

describe("meeting history database budget", () => {
  it("uses one bounded read-only transaction rather than five pooled concurrent reads", async () => {
    expect(await meetingRelationshipContext({ personIds: ["synthetic-person"] }, new Date())).toBe("");
    expect(mocked.transaction).toHaveBeenCalledWith(expect.any(Function), { accessMode: "read only" });
    const dialect = new PgDialect();
    const commands = mocked.execute.mock.calls.map(([query]) => dialect.sqlToQuery(query!).sql);
    expect(commands).toEqual(["SET LOCAL statement_timeout = '3s'", "SET LOCAL lock_timeout = '1s'"]);
    expect(mocked.select).toHaveBeenCalledTimes(5);
  });
});
