import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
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

// From source (dev, tests) this file sits in lib/db/src, so the SQL is in
// ../migrations. In production it is bundled into artifacts/api-server/dist,
// where the build copies the folder to dist/migrations. CRM_MIGRATIONS_DIR
// overrides both; the workspace path is a last resort.
function resolveMigrationsDirectory(): string {
  const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    process.env.CRM_MIGRATIONS_DIR,
    path.resolve(moduleDirectory, "../migrations"),
    path.resolve(moduleDirectory, "migrations"),
    path.resolve(process.cwd(), "lib/db/migrations"),
  ].filter((candidate): candidate is string => Boolean(candidate));
  const found = candidates.find((candidate) => existsSync(path.join(candidate, "BASELINE.txt")));
  if (!found) throw new Error(`Migrations folder not found; looked in ${candidates.join(", ")}`);
  return found;
}

let cachedMigrationsDirectory: string | undefined;
function defaultMigrationsDirectory(): string {
  cachedMigrationsDirectory ??= resolveMigrationsDirectory();
  return cachedMigrationsDirectory;
}
const BASELINE_FILE = "BASELINE.txt";
const lockKey = 8_782_941_023;
// Data conversions take their own lock so a long conversion never holds up an
// API instance that is starting (and waiting on the schema lock above).
const conversionLockKey = 8_782_941_024;

/** True when a required name ("0303" or "0303_backfill.sql") is journaled. */
export function isRequirementMet(required: string, journaled: Iterable<string>): boolean {
  for (const name of journaled) {
    if (name === required || name === `${required}.sql` || name.startsWith(`${required}_`)) return true;
  }
  return false;
}

/** Top-level transaction control would break dry runs (a COMMIT inside the file would make them real). */
export function hasTransactionControl(sql: string): boolean {
  return /^\s*(BEGIN|COMMIT|ROLLBACK|START\s+TRANSACTION)\s*;/im.test(sql);
}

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
  const directory = options.migrationsDirectory ?? defaultMigrationsDirectory();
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
  const baselineLines = (await readFile(path.join(options.migrationsDirectory ?? defaultMigrationsDirectory(), BASELINE_FILE), "utf8"))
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
      if (file.requires.some((required) => !isRequirementMet(required, applied.keys()))) {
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
        } finally {
          await client.query("RESET lock_timeout").catch(() => undefined);
          if (options.journalSchema && file.noTransaction) await client.query("RESET search_path").catch(() => undefined);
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

async function readRunbooks(directory: string): Promise<Array<{ name: string; prefixes: string[] }>> {
  const names = (await readdir(directory)).filter((name) => name.endsWith("_RUNBOOK.md"));
  return names.map((name) => ({ name, prefixes: [...name.matchAll(/(?:^|[_-])(\d{4})(?=[_-])/g)].map((m) => m[1]!) }));
}

async function runbookFor(file: string, directory: string, runbooks: Array<{ name: string; prefixes: string[] }>) {
  const stem = file.replace(/\.sql$/, "");
  const prefix = /^(\d{4})_/.exec(file)?.[1];
  const match = runbooks.find((r) => r.name === `${stem}_RUNBOOK.md`)
    ?? (prefix ? runbooks.find((r) => r.prefixes.includes(prefix)) : undefined);
  if (!match) return null;
  const text = await readFile(path.join(directory, match.name), "utf8");
  return { name: match.name, text: text.slice(0, 20_000) };
}

export async function listMigrationState(pool: Pool, options: MigrationRunnerOptions = {}) {
  await ensureJournal(pool, options);
  const directory = options.migrationsDirectory ?? defaultMigrationsDirectory();
  const [files, journal, runs, runbooks] = await Promise.all([
    listMigrationFiles(options),
    pool.query<{ file_name: string; source: string; applied_at: Date; applied_by: string }>(
      `SELECT file_name, source, applied_at, applied_by FROM ${journalTable("crm_migrations", options)}`,
    ),
    pool.query(
      `SELECT id, file_name, mode, started_by, started_at, finished_at, status, error
       FROM ${journalTable("crm_data_conversion_runs", options)} ORDER BY started_at DESC LIMIT 100`,
    ),
    readRunbooks(directory),
  ]);
  const applied = new Map(journal.rows.map((row) => [row.file_name, row]));
  const waitingSchema = files
    .filter((file) => file.kind === "schema" && !applied.has(file.file))
    .map((file) => ({ file: file.file, waitingOn: file.requires.filter((r) => !isRequirementMet(r, applied.keys())) }));
  const pending = files.filter((file) => file.kind === "data" && !applied.has(file.file));
  return {
    // Only files that still need someone: journaled history (including the baseline) is left out.
    conversions: await Promise.all(pending.map(async (file) => ({
      file: file.file, sha256: file.sha256, missingHeader: file.missingHeader,
      noTransaction: file.noTransaction, requires: file.requires,
      transactionControl: hasTransactionControl(file.sql),
      waitingOn: file.requires.filter((r) => !isRequirementMet(r, applied.keys())),
      blocks: waitingSchema.filter((w) => w.waitingOn.some((r) => isRequirementMet(r, [file.file]))).map((w) => w.file),
      runbook: await runbookFor(file.file, directory, runbooks),
    }))),
    waitingSchema: waitingSchema.filter((w) => w.waitingOn.length > 0),
    pendingSchema: waitingSchema.filter((w) => w.waitingOn.length === 0).map((w) => w.file),
    runs: runs.rows,
  };
}

export async function getDataConversionRun(pool: Pool, id: string, options: MigrationRunnerOptions = {}) {
  await ensureJournal(pool, options);
  const [row] = (await pool.query(
    `SELECT * FROM ${journalTable("crm_data_conversion_runs", options)} WHERE id = $1`, [id],
  )).rows;
  return row ?? null;
}

function resultSets(raw: unknown): Array<{ columns: string[]; rows: unknown[]; truncated: boolean }> {
  const values = Array.isArray(raw) ? raw : [raw];
  return values.filter((value): value is { fields: Array<{ name: string }>; rows: unknown[] } =>
    Boolean(value && typeof value === "object" && "fields" in value && "rows" in value),
  // Statements that return no columns (CREATE, INSERT without RETURNING) are not result sets.
  ).filter((value) => value.fields.length > 0).map((value) => ({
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
  options: MigrationRunnerOptions = {},
) {
  await ensureJournal(pool, options);
  const migrations = journalTable("crm_migrations", options);
  const runs = journalTable("crm_data_conversion_runs", options);
  const file = (await listMigrationFiles(options)).find((entry) => entry.file === fileName && entry.kind === "data");
  if (!file) throw new Error("Data conversion was not found");
  if (file.noTransaction && mode === "dry_run") throw new Error("This conversion cannot be dry-run");
  if (hasTransactionControl(file.sql)) {
    throw new Error("This file has its own BEGIN/COMMIT. Remove them so the screen can control the transaction.");
  }
  const journaled = (await pool.query<{ file_name: string }>(`SELECT file_name FROM ${migrations}`)).rows.map((r) => r.file_name);
  const unmet = file.requires.filter((r) => !isRequirementMet(r, journaled));
  if (unmet.length) throw new Error(`Run these first: ${unmet.join(", ")}`);
  if (mode === "run" && journaled.includes(file.file)) throw new Error("This conversion has already been applied");
  const client = await pool.connect();
  const id = randomUUID();
  const inTransaction = !file.noTransaction;
  try {
    await client.query("SELECT pg_advisory_lock($1)", [options.lockKey ?? conversionLockKey]);
    // The run row is written outside the conversion's transaction, so a failure is still recorded.
    await client.query(
      `INSERT INTO ${runs} (id, file_name, sha256, mode, started_by, status) VALUES ($1,$2,$3,$4,$5,'failed')`,
      [id, file.file, file.sha256, mode, actorUserId],
    );
    if (inTransaction) await client.query("BEGIN");
    try {
      await client.query(inTransaction ? "SET LOCAL statement_timeout = '10min'" : "SET statement_timeout = '10min'");
      if (options.journalSchema) {
        await client.query(`${inTransaction ? "SET LOCAL" : "SET"} search_path TO "${options.journalSchema}"`);
      }
      const results = resultSets(await client.query(file.sql));
      if (mode === "dry_run") {
        await client.query("ROLLBACK");
        await client.query(`UPDATE ${runs} SET finished_at=now(), status='rolled_back', results=$2 WHERE id=$1`, [id, JSON.stringify(results)]);
      } else {
        // The journal row commits with the conversion, so a file is never recorded as applied without its changes.
        await client.query(
          `INSERT INTO ${migrations} (file_name,sha256,kind,applied_by,source)
           VALUES ($1,$2,'data',$3,'admin') ON CONFLICT (file_name) DO NOTHING`,
          [file.file, file.sha256, actorUserId],
        );
        if (inTransaction) await client.query("COMMIT");
        await client.query(`UPDATE ${runs} SET finished_at=now(), status='succeeded', results=$2 WHERE id=$1`, [id, JSON.stringify(results)]);
      }
    } catch (error) {
      if (inTransaction) await client.query("ROLLBACK").catch(() => undefined);
      await client.query(`UPDATE ${runs} SET finished_at=now(), status='failed', error=$2 WHERE id=$1`, [id, error instanceof Error ? error.message.slice(0, 10_000) : String(error)]);
      throw error;
    }
    return id;
  } finally {
    if (!inTransaction) {
      await client.query("RESET statement_timeout").catch(() => undefined);
      if (options.journalSchema) await client.query("RESET search_path").catch(() => undefined);
    }
    await client.query("SELECT pg_advisory_unlock($1)", [options.lockKey ?? conversionLockKey]).catch(() => undefined);
    client.release();
  }
}

export async function markDataConversionApplied(pool: Pool, fileName: string, actorUserId: string, note: string, options: MigrationRunnerOptions = {}) {
  const file = (await listMigrationFiles(options)).find((entry) => entry.file === fileName && entry.kind === "data");
  if (!file) throw new Error("Data conversion was not found");
  await ensureJournal(pool, options);
  await pool.query(
    `INSERT INTO ${journalTable("crm_migrations", options)} (file_name,sha256,kind,applied_by,source)
     VALUES ($1,$2,'data',$3,'admin') ON CONFLICT (file_name) DO NOTHING`,
    [file.file, file.sha256, actorUserId],
  );
  const id = randomUUID();
  await pool.query(
    `INSERT INTO ${journalTable("crm_data_conversion_runs", options)}
     (id,file_name,sha256,mode,started_by,finished_at,status,error,results)
     VALUES ($1,$2,$3,'run',$4,now(),'succeeded',$5,'[]'::jsonb)`,
    [id, file.file, file.sha256, actorUserId, `Marked applied by hand: ${note.slice(0, 4_000)}`],
  );
  return id;
}
