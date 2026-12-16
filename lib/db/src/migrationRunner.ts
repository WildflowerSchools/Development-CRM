import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { Pool } from "pg";

export type MigrationKind = "schema" | "data";
export type MigrationHeader = {
  kind: MigrationKind;
  noTransaction: boolean;
  requires: string[];
  missingHeader: boolean;
};
export type MigrationFile = MigrationHeader & { file: string; sql: string; sha256: string };

const migrationsDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../migrations",
);
const BASELINE_FILE = "BASELINE.txt";
const lockKey = 8_782_941_023;

function parseHeader(sql: string): MigrationHeader {
  const line = sql.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const matched = /^--\s*migrate:\s*(schema|data)(?:\s+(.+))?$/i.exec(line);
  if (!matched) return { kind: "data", noTransaction: false, requires: [], missingHeader: true };
  const options = matched[2] ?? "";
  return {
    kind: matched[1]!.toLowerCase() as MigrationKind,
    noTransaction: /\bno-transaction\b/.test(options),
    requires: [...options.matchAll(/\brequires=([^\s]+)/g)].flatMap((m) => m[1]!.split(",").filter(Boolean)),
    missingHeader: false,
  };
}

export type MigrationRunnerOptions = { migrationsDirectory?: string; lockKey?: number; journalSchema?: string };
function journalTable(name: string, options: MigrationRunnerOptions) {
  const schema = options.journalSchema ?? "public";
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(schema)) throw new Error("Invalid journal schema");
  return `"${schema}"."${name}"`;
}
export async function listMigrationFiles(options: MigrationRunnerOptions = {}): Promise<MigrationFile[]> {
  const directory = options.migrationsDirectory ?? migrationsDirectory;
  const entries = (await readdir(directory))
    .filter((file) => file.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));
  return Promise.all(entries.map(async (file) => {
    const sql = await readFile(path.join(directory, file), "utf8");
    return {
      file,
      sql,
      sha256: createHash("sha256").update(sql).digest("hex"),
      ...parseHeader(sql),
    };
  }));
}

async function ensureJournal(pool: Pool, options: MigrationRunnerOptions = {}) {
  const migrations = journalTable("crm_migrations", options);
  const runs = journalTable("crm_data_conversion_runs", options);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${migrations} (
      file_name text PRIMARY KEY,
      sha256 text NOT NULL,
      kind text NOT NULL CHECK (kind IN ('schema', 'data')),
      applied_at timestamptz NOT NULL DEFAULT now(),
      applied_by text NOT NULL,
      source text NOT NULL CHECK (source IN ('startup', 'baseline', 'admin'))
    );
    CREATE TABLE IF NOT EXISTS ${runs} (
      id text PRIMARY KEY,
      file_name text NOT NULL,
      sha256 text NOT NULL,
      mode text NOT NULL CHECK (mode IN ('dry_run', 'run')),
      started_by text NOT NULL,
      started_at timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz,
      status text NOT NULL CHECK (status IN ('succeeded', 'failed', 'rolled_back')),
      error text,
      results jsonb NOT NULL DEFAULT '[]'::jsonb
    );
  `);
}

export function expectedBaselineFiles(files: MigrationFile[]): string[] {
  return files.filter((file) => {
    const prefix = Number(/^(\d{4})_/.exec(file.file)?.[1]);
    return Number.isFinite(prefix) && prefix <= 301 && file.file !== "0297_reconciliation_match_groups.sql";
  }).map((file) => file.file);
}

export async function adoptMigrationBaseline(pool: Pool, files: MigrationFile[], options: MigrationRunnerOptions = {}): Promise<number> {
  const migrations = journalTable("crm_migrations", options);
  const [{ count }] = (await pool.query<{ count: string }>(`SELECT count(*) FROM ${migrations}`)).rows;
  if (Number(count) > 0) return 0;
  const baselineLines = (await readFile(path.join(options.migrationsDirectory ?? migrationsDirectory, BASELINE_FILE), "utf8"))
    .split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  const baseline = baselineLines.length > 0
    ? new Set(baselineLines)
    : new Set(expectedBaselineFiles(files));
  const known = new Map(files.map((file) => [file.file, file]));
  let adopted = 0;
  for (const name of baseline) {
    const file = known.get(name);
    if (!file) throw new Error(`Baseline references missing migration ${name}`);
    await pool.query(
      `INSERT INTO ${migrations} (file_name, sha256, kind, applied_by, source)
       VALUES ($1, $2, $3, 'baseline', 'baseline') ON CONFLICT (file_name) DO NOTHING`,
      [file.file, file.sha256, file.kind],
    );
    adopted++;
  }
  return adopted;
}

async function withRetry<T>(work: () => Promise<T>): Promise<T> {
  let error: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return await work(); } catch (caught) {
      error = caught;
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
  throw error;
}

export async function runStartupSchemaMigrations(pool: Pool, log: (message: string, fields?: object) => void, options: MigrationRunnerOptions = {}): Promise<void> {
  const client = await pool.connect();
  try {
    const advisoryLockKey = options.lockKey ?? lockKey;
    await client.query("SELECT pg_advisory_lock($1)", [advisoryLockKey]);
    await ensureJournal(pool, options);
    const files = await listMigrationFiles(options);
    const adopted = await adoptMigrationBaseline(pool, files, options);
    const applied = new Map((await pool.query<{ file_name: string; sha256: string }>(
      `SELECT file_name, sha256 FROM ${journalTable("crm_migrations", options)}`,
    )).rows.map((row) => [row.file_name, row.sha256]));
    let ran = 0;
    for (const file of files.filter((entry) => entry.kind === "schema")) {
      const prior = applied.get(file.file);
      if (prior) {
        if (prior !== file.sha256) log("Migration file changed after journaling; skipping", { file: file.file });
        continue;
      }
      if (file.requires.some((required) => !applied.has(required.endsWith(".sql") ? required : `${required}`))) {
        log("Migration waiting for required conversion", { file: file.file, requires: file.requires });
        continue;
      }
      await withRetry(async () => {
        if (!file.noTransaction) await client.query("BEGIN");
        try {
          if (options.journalSchema) await client.query(
            `${file.noTransaction ? "SET" : "SET LOCAL"} search_path TO "${options.journalSchema}"`,
          );
          await client.query("SET lock_timeout = '15s'");
          await client.query(file.sql);
          await client.query(
            `INSERT INTO ${journalTable("crm_migrations", options)} (file_name, sha256, kind, applied_by, source)
             VALUES ($1, $2, 'schema', 'startup', 'startup')`,
            [file.file, file.sha256],
          );
          if (!file.noTransaction) await client.query("COMMIT");
        } catch (error) {
          if (!file.noTransaction) await client.query("ROLLBACK");
          throw error;
        }
      });
      applied.set(file.file, file.sha256);
      ran++;
      log("Applied schema migration", { file: file.file, noTransaction: file.noTransaction });
    }
    log("Schema migration startup complete", { applied: ran, baselineAdopted: adopted });
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [options.lockKey ?? lockKey]).catch(() => undefined);
    client.release();
  }
}

export async function listMigrationState(pool: Pool) {
  await ensureJournal(pool);
  const [files, journal, runs] = await Promise.all([
    listMigrationFiles(),
    pool.query<{ file_name: string; source: string; applied_at: Date; applied_by: string }>(
      "SELECT file_name, source, applied_at, applied_by FROM crm_migrations",
    ),
    pool.query("SELECT * FROM crm_data_conversion_runs ORDER BY started_at DESC LIMIT 100"),
  ]);
  const applied = new Map(journal.rows.map((row) => [row.file_name, row]));
  return {
    conversions: files.filter((file) => file.kind === "data").map((file) => ({
      file: file.file, sha256: file.sha256, missingHeader: file.missingHeader,
      noTransaction: file.noTransaction, requires: file.requires,
      applied: applied.get(file.file) ?? null,
      waitingOn: file.requires.filter((required) => !applied.has(required)),
    })),
    runs: runs.rows,
  };
}

function resultSets(raw: unknown): Array<{ columns: string[]; rows: unknown[]; truncated: boolean }> {
  const values = Array.isArray(raw) ? raw : [raw];
  return values.filter((value): value is { fields: Array<{ name: string }>; rows: unknown[] } =>
    Boolean(value && typeof value === "object" && "fields" in value && "rows" in value),
  ).map((value) => ({
    columns: value.fields.map((field) => field.name),
    rows: value.rows.slice(0, 5_000),
    truncated: value.rows.length > 5_000,
  }));
}

export async function runDataConversion(
  pool: Pool,
  fileName: string,
  actorUserId: string,
  mode: "dry_run" | "run",
) {
  await ensureJournal(pool);
  const file = (await listMigrationFiles()).find((entry) => entry.file === fileName && entry.kind === "data");
  if (!file) throw new Error("Data conversion was not found");
  if (file.noTransaction && mode === "dry_run") throw new Error("This conversion cannot be dry-run");
  const client = await pool.connect();
  const id = randomUUID();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [lockKey]);
    await client.query(
      `INSERT INTO crm_data_conversion_runs
       (id, file_name, sha256, mode, started_by, status) VALUES ($1,$2,$3,$4,$5,'failed')`,
      [id, file.file, file.sha256, mode, actorUserId],
    );
    await client.query("SET statement_timeout = '10min'");
    if (mode === "dry_run") await client.query("BEGIN");
    try {
      const result = await client.query(file.sql);
      const results = resultSets(result);
      if (mode === "dry_run") {
        await client.query("ROLLBACK");
        await client.query("UPDATE crm_data_conversion_runs SET finished_at=now(), status='rolled_back', results=$2 WHERE id=$1", [id, JSON.stringify(results)]);
      } else {
        await client.query(
          `INSERT INTO crm_migrations (file_name,sha256,kind,applied_by,source)
           VALUES ($1,$2,'data',$3,'admin') ON CONFLICT (file_name) DO NOTHING`,
          [file.file, file.sha256, actorUserId],
        );
        await client.query("UPDATE crm_data_conversion_runs SET finished_at=now(), status='succeeded', results=$2 WHERE id=$1", [id, JSON.stringify(results)]);
      }
    } catch (error) {
      if (mode === "dry_run") await client.query("ROLLBACK").catch(() => undefined);
      await client.query("UPDATE crm_data_conversion_runs SET finished_at=now(), status='failed', error=$2 WHERE id=$1", [id, error instanceof Error ? error.message.slice(0, 10_000) : String(error)]);
      throw error;
    }
    return id;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [lockKey]).catch(() => undefined);
    client.release();
  }
}

export async function markDataConversionApplied(pool: Pool, fileName: string, actorUserId: string, note: string) {
  const file = (await listMigrationFiles()).find((entry) => entry.file === fileName && entry.kind === "data");
  if (!file) throw new Error("Data conversion was not found");
  await ensureJournal(pool);
  await pool.query(
    `INSERT INTO crm_migrations (file_name,sha256,kind,applied_by,source)
     VALUES ($1,$2,'data',$3,'admin') ON CONFLICT (file_name) DO NOTHING`,
    [file.file, file.sha256, actorUserId],
  );
  const id = randomUUID();
  await pool.query(
    `INSERT INTO crm_data_conversion_runs
     (id,file_name,sha256,mode,started_by,finished_at,status,error,results)
     VALUES ($1,$2,$3,'run',$4,now(),'succeeded',$5,'[]'::jsonb)`,
    [id, file.file, file.sha256, actorUserId, `Marked applied by hand: ${note.slice(0, 4_000)}`],
  );
  return id;
}
