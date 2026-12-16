# Migration runner

Every new SQL migration starts with one of these first-line headers:

- `-- migrate: schema` — applied automatically when the API starts.
- `-- migrate: data` — never applied at startup; an administrator runs it from
  **App Improvements → Data conversions**.
- `-- migrate: schema no-transaction` — for PostgreSQL statements that cannot
  run in a transaction, such as `ALTER TYPE ... ADD VALUE` and
  `CREATE INDEX CONCURRENTLY`.
- `-- migrate: schema requires=<file.sql or 4-digit number>` — waits without
  blocking startup until the listed file has a journal entry. Use it for a
  constraint that needs a data backfill first. After the backfill runs, the
  Data conversions screen's **Apply waiting schema now** applies it without a
  restart.

A headerless SQL file is treated as a data conversion and is never run
automatically. Historical baseline files (`BASELINE.txt`) intentionally remain
headerless.

Rules for new files:

- Keep schema files fast and idempotent (`IF NOT EXISTS`, guarded `DO` blocks):
  they run while an API instance starts, with a 15-second lock timeout, and a
  failure stops that instance from starting.
- Don't put `BEGIN`/`COMMIT`/`ROLLBACK` in a file. The runner and the Data
  conversions screen open the transaction (a COMMIT inside a file would make a
  dry run real), and the screen refuses files that contain them.
- A data file's `SELECT`s are its report: each result set is saved with the run
  and shown on the screen (up to 5,000 rows each). Write a `*_RUNBOOK.md` next
  to it when there's a preflight or a review step; the screen shows it.
- Never print secrets, and keep reports to counts and ids where you can.

# Migration numbering rule

Before adding a new migration file, check the highest sequence number already
used in this directory (`ls lib/db/migrations | sort | tail`) and take the next
free number. Duplicate prefixes make it easy to skip or double-apply a file and
let dev and prod diverge silently.

- Never rename a migration that has already been applied to production —
  renumber only not-yet-applied duplicates.
- Files numbered through 0301 were applied by hand with psql (see their
  `*_RUNBOOK.md`). Newer files are applied by the runner or the Data
  conversions screen, not by hand.

Historical note (2026-07-20): three files briefly shared the `0140` prefix.
All three were already fully applied (and idempotent no-ops) in prod, so two
were renumbered for uniqueness: `0140_add_coding_form_row_overrides.sql` →
`0142_...` and `0140_drop_gift_header_columns.sql` → `0143_...`;
`0140_fundraising_campaigns.sql` (the earliest) kept its number. Older
duplicate prefixes (e.g. the three `0130` files) predate this rule and remain
untouched because they are applied history.
