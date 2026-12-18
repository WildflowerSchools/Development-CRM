---
status: runbook
last_verified: 2026-12-18
---

# Ways of working

How a change gets from an idea to production in this repository, and how
several agents (Claude threads, Codex, Replit Agent, people) work here at the
same time. The rules in [`../AGENTS.md`](../AGENTS.md) come first; this file is
the detail.

## Where things live

| What | Where |
|---|---|
| Code source of truth | GitHub `WildflowerSchools/Development-CRM`, branch `main` (public repository) |
| Dev app and dev database | The Replit workspace "Wildflower CRM". It follows `main` by itself (see Dev sync) |
| Production | Replit Autoscale deployment, https://wfcrm.replit.app, with its own database |
| Migrations | `lib/db/migrations/` (rules in its [`README.md`](../lib/db/migrations/README.md)) |
| Staff bug reports | In-app feedback queue: Admin → App Improvements → Feedback |
| Data conversions | Admin → App Improvements → Data conversions (`?tab=data-conversions`) |
| Claude skills for staff | [`../claude-skills/`](../claude-skills/README.md) |

Vercel is not part of delivery; ignore any Vercel check on a pull request.

## The path of a change

1. **Branch from the latest `main`.** One task per branch. Name it for the
   agent and the task: `claude/<topic>`, `codex/<topic>`, `agent/<topic>`.
2. **Open the pull request early** (a draft is fine) so other agents can see
   what is being worked on. The PR is the claim on the work.
3. **Build and test** following `replit.md` (contract first, the narrow
   invariant test, scoped checks while iterating, the full checks before
   asking for review).
4. **Describe the PR** with the template in `.github/pull_request_template.md`:
   what changed for users, tests run, and above all whether it carries a
   migration or a by-hand step (a secret, a Clerk setting, a connector to
   re-add, a data conversion to run).
5. **Wait for Matt's go.** He says "merge N" or "merge and publish". Nobody
   merges on another agent's say-so. Squash merge is the norm.
6. **Dev picks it up by itself** (Dev sync, below). Check it landed.
7. **Publish happens only on Matt's direct instruction.** See Publishing.
8. **Verify on the live app** once published, and close the loop with the
   person who reported the problem (for a feedback-queue item, set it resolved
   with a note on what changed).

## Dev sync (no Replit Agent needed)

`scripts/dev-sync.mjs` runs inside the Replit workspace whenever the API dev
command is running: at start and every 2 minutes. It merges `origin/main` into
the workspace (never rebases), reinstalls packages when the lockfile changed,
pushes the Drizzle schema to the **dev** database, and restarts the dev API
when API or lib code changed. It writes `.dev-sync/status.json` (not
committed).

- After a merge, read `.dev-sync/status.json` (the Replit connector's
  `read_app_file` works and costs nothing). Look at `result`, `head`,
  `origin_main`, `api_restarted` and `migrate`.
- If `at` is old or `head` is behind `origin_main`, the workspace is asleep.
  Ask Matt to open the repl and press Run. Do not ask the Replit Agent to pull,
  migrate or restart: every Agent request is a paid run.
- Dev sync skips when the workspace is on another branch, when a merge is in
  progress, or when `DEV_SYNC=off`. A conflicting merge is aborted and
  reported. Commits made inside the repl still need a push to reach GitHub.
- Answer questions about dev data with the CRM connector, not the Agent.

## Migrations

Read [`lib/db/migrations/README.md`](../lib/db/migrations/README.md). In short:

- Every new file starts with a header. `-- migrate: schema` applies
  automatically when the API starts (keep it fast and idempotent).
  `-- migrate: data` never runs on its own: Matt runs it from the Data
  conversions screen (dry run first). `requires=` makes a schema file wait for
  a data file.
- No `BEGIN`/`COMMIT` in a file. A data file's `SELECT`s are its report.
- Agents never run SQL against production and never hand Matt raw `psql`
  commands for new files. Files numbered 0301 and below were applied by hand;
  that path is closed.
- **Drizzle must declare SQL-created objects exactly as production has them**:
  constraint versus index, foreign-key names (default `*_fkey`), enum value
  order (`ADD VALUE` appends). Otherwise the next publish tries to drop or
  rebuild them. Test a Drizzle change against a scratch database shaped like
  production with `drizzle-kit push --verbose --strict`.
- `drizzle-kit push` is not transactional and exits 0 on SQL errors; read its
  output.

## Publishing

Matt publishes, or tells an agent to. When a change touched the schema,
publishing from chat is refused and Matt publishes on the Replit website, where
Replit diffs the dev database against production and shows the SQL it will run
**before** the migration runner starts.

- Before he approves, ask Matt to paste the "View full SQL" and review it. Only
  additive statements should appear. Any `DROP` means Drizzle and production
  disagree: stop and fix Drizzle in a PR.
- Never choose "copy dev to prod" or "Investigate with Agent".
- Make sure dev sync is current first (a stale dev database produces a
  destructive plan).
- After publishing, check the live app and the deployment logs, and say what
  a data conversion or by-hand step still needs doing.

## Working alongside other agents

Several agents can work at once if each keeps to its own branch and these rules:

- **Check open PRs before starting** (`gh api repos/WildflowerSchools/Development-CRM/pulls`).
  If another PR touches the same subsystem, say so and coordinate through Matt
  rather than racing it.
- **Migration numbers collide.** Take the next free number after both `main`
  and every open PR's migrations. If `main` moves past you, renumber your
  unmerged file before merge. Never renumber a file that has run in production.
- **Generated code conflicts.** Never resolve a conflict inside
  `lib/api-zod/src/generated` or `lib/api-client-react/src/generated` by hand:
  merge `openapi.yaml`, then rerun `pnpm --filter @workspace/api-spec run codegen`.
- **Merge `main` into your branch** (don't rebase a branch someone else may
  have pulled) and re-run the checks before asking for the merge.
- **One release at a time.** Whoever Matt asked to publish owns it until the
  live check is done. Others don't merge schema changes in the meantime.
- **The dev database is shared** with real people. Tests use the dedicated test
  database; e2e and manual checks use unique, obviously fake names and clean
  up after themselves.
- **Don't run the Replit Agent in parallel** with GitHub work: anything it
  commits in the repl must be pushed by hand and can conflict with dev sync.
- **Leave a record.** The PR description is the durable record of what changed
  and why. Claude project threads also keep a build log outside the repo.

## Running checks in a cloud container

Agents outside Replit (Claude Code on the web, Codex) need:

- Node 24, pnpm 10 (lockfile v9), and PostgreSQL 16 with the
  `pg_trgm` extension available for the API tests. Set `DATABASE_URL` to a
  scratch database; the API tests create and use `<db>_test` themselves.
- Network access to `cdn.sheetjs.com` for the `xlsx` package. Where it is
  blocked, install with a temporary local override of that dependency and do
  not commit the override.
- Some API test files fail outside Replit for environment reasons (missing
  secrets or services). Compare against a run on `main` before calling a
  failure yours, and say in the PR which failures already existed.
- Never commit secrets, `.env` files, or dumps of CRM data.

## Feedback queue and Slack reports

- Read the queue with the CRM connector's `list_feedback` / `get_feedback`;
  change only status and admin notes with `update_feedback`.
- A bug fix or improvement is proposed to Matt privately first. On his
  approval it is built as a PR and follows the path above.
- Reports also arrive in Slack `#tech-development-crm`. Anything posted there
  on Matt's behalf by an agent ends with "_— Claude, for Matt_".
