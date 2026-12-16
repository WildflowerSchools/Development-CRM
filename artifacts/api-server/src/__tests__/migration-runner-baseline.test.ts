import { describe, expect, it } from "vitest";
import { expectedBaselineFiles, listMigrationFiles } from "@workspace/db";

describe("migration runner baseline policy", () => {
  it("includes every numbered SQL migration through 0301 except 0297 and none after", async () => {
    const files = await listMigrationFiles();
    const expected = expectedBaselineFiles(files);
    const listed = new Set(expected);
    for (const file of files) {
      const prefix = Number(/^(\d{4})_/.exec(file.file)?.[1]);
      if (!Number.isFinite(prefix)) continue;
      if (prefix <= 301 && file.file !== "0297_reconciliation_match_groups.sql") {
        expect(listed.has(file.file)).toBe(true);
      }
      if (prefix >= 302 || file.file === "0297_reconciliation_match_groups.sql") {
        expect(listed.has(file.file)).toBe(false);
      }
    }
  });
});
