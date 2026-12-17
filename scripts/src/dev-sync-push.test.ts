import { test } from "node:test";
import assert from "node:assert/strict";
import { pushSucceeded } from "../dev-sync-push.mjs";

const applied = "[⣷] Pulling schema from database...\n[✓] Pulling schema from database...\n[✓] Changes applied";
const unchanged = "[✓] Pulling schema from database...\n[i] No changes detected";
// What drizzle-kit printed (with exit code 0) when a push stopped part-way on Dec 16, 2026.
const failedMidway = [
  "[✓] Pulling schema from database...",
  "error: operator does not exist: text <> reconciliation_group_adjustment_source",
  "    at /node_modules/pg/lib/client.js:631:17 {",
  "  length: 233,",
  "  severity: 'ERROR',",
  "  hint: 'No operator matches the given name and argument types. You might need to add explicit type casts.',",
  "  file: 'parse_oper.c',",
  "  routine: 'op_error'",
  "}",
].join("\n");

test("a push that applied changes or had none succeeds", () => {
  assert.equal(pushSucceeded(true, applied), true);
  assert.equal(pushSucceeded(true, unchanged), true);
});

test("a push that printed a database error fails even with exit code 0", () => {
  assert.equal(pushSucceeded(true, failedMidway), false);
});

test("a push with no success line, or a non-zero exit, fails", () => {
  assert.equal(pushSucceeded(true, "[✓] Pulling schema from database..."), false);
  assert.equal(pushSucceeded(false, applied), false);
});
