import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { pool, runStartupSchemaMigrations } from "@workspace/db";

const cleanups: Array<() => Promise<void>> = [];
async function fixture(files: Record<string, string>) {
  const schema = `mr_test_${Math.random().toString(36).slice(2)}`;
  const dir = await mkdtemp(path.join(os.tmpdir(), "mr-"));
  await pool.query(`CREATE SCHEMA "${schema}"`);
  await Promise.all(Object.entries(files).map(([name, body]) => writeFile(path.join(dir, name), body)));
  cleanups.push(async () => { await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); await rm(dir, { recursive: true, force: true }); });
  return { schema, dir, lockKey: Math.floor(Math.random() * 1_000_000_000) };
}
afterEach(async () => { await Promise.all(cleanups.splice(0).map((cleanup) => cleanup())); });

describe("migration runner", () => {
  it("adopts baseline rows without executing baseline SQL", async () => {
    const f = await fixture({ "BASELINE.txt": "0001_baseline.sql\n", "0001_baseline.sql": "-- migrate: schema\nSELECT 1/0;" });
    await runStartupSchemaMigrations(pool, () => undefined, { migrationsDirectory: f.dir, journalSchema: f.schema, lockKey: f.lockKey });
    const rows = await pool.query(`SELECT source FROM "${f.schema}".crm_migrations`);
    expect(rows.rows).toEqual([{ source: "baseline" }]);
  });
  it("applies a pending schema migration once", async () => {
    const f = await fixture({ "BASELINE.txt": "", "0305_once.sql": "-- migrate: schema\nCREATE TABLE once_marker (id int);" });
    const opts = { migrationsDirectory: f.dir, journalSchema: f.schema, lockKey: f.lockKey };
    await runStartupSchemaMigrations(pool, () => undefined, opts);
    await runStartupSchemaMigrations(pool, () => undefined, opts);
    expect((await pool.query(`SELECT count(*) FROM "${f.schema}".crm_migrations`)).rows[0].count).toBe("1");
  });
  it("rolls back a failing schema migration without journaling it", async () => {
    const f = await fixture({ "BASELINE.txt": "", "0305_fail.sql": "-- migrate: schema\nCREATE TABLE should_rollback (id int); SELECT 1/0;" });
    await expect(runStartupSchemaMigrations(pool, () => undefined, { migrationsDirectory: f.dir, journalSchema: f.schema, lockKey: f.lockKey })).rejects.toThrow();
    expect((await pool.query(`SELECT count(*) FROM "${f.schema}".crm_migrations`)).rows[0].count).toBe("0");
    expect((await pool.query(`SELECT to_regclass('${f.schema}.should_rollback') AS table`)).rows[0].table).toBeNull();
  });
});
