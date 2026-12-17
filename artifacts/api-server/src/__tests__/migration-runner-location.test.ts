import { describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { listMigrationFiles } from "@workspace/db";

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const runnerSource = path.resolve(here, "../../../../lib/db/src/migrationRunner.ts");
const migrationsSource = path.resolve(here, "../../../../lib/db/migrations");

describe("migration files location", () => {
  it("finds lib/db/migrations when run from source", async () => {
    const files = await listMigrationFiles();
    expect(files.map((file) => file.file)).toContain("0302_connector_request_id_schema.sql");
  });

  // Production runs a bundle from artifacts/api-server/dist, where
  // "../migrations" does not exist; build.mjs copies the folder to
  // dist/migrations. Reproduce that layout and run from another cwd.
  it("finds dist/migrations next to a bundle", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "crm-bundle-"));
    try {
      const dist = path.join(root, "artifacts", "api-server", "dist");
      const entry = path.join(root, "entry.ts");
      await writeFile(entry, `import { listMigrationFiles } from ${JSON.stringify(runnerSource)};\n` +
        `listMigrationFiles().then((files) => console.log(files.length));\n`);
      await build({ entryPoints: [entry], bundle: true, platform: "node", format: "esm", outfile: path.join(dist, "index.mjs"), external: ["pg"], logLevel: "silent" });
      await cp(migrationsSource, path.join(dist, "migrations"), { recursive: true });
      const env = { ...process.env };
      delete env.CRM_MIGRATIONS_DIR;
      const { stdout } = await run(process.execPath, [path.join(dist, "index.mjs")], { cwd: os.tmpdir(), env });
      expect(Number(stdout.trim())).toBeGreaterThan(300);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});
