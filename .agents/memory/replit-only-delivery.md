---
name: Fundraising CRM uses Replit-only delivery
description: Ignore Vercel checks and previews; GitHub main is the source, Replit dev follows it via dev sync, and the owner publishes from Replit.
---

# Fundraising CRM uses Replit-only delivery

Vercel is not part of the Wildflower Fundraising CRM's supported build,
preview, review, or production path. A Vercel status check on a GitHub pull
request is irrelevant to release readiness and should not be monitored or
reported as a CRM deployment signal.

GitHub `main` is the code source of truth and Replit owns the running
deployment. Since Dec 2026 the Replit workspace follows `main` by itself
(`scripts/dev-sync.mjs`, status in `.dev-sync/status.json`); do not ask the
Replit Agent to pull or reconcile. The full path is in
[`docs/ways-of-working.md`](../../docs/ways-of-working.md).

Commits made inside the repl (by the Replit Agent or by hand) still have to be
pushed to GitHub before they count, and must be compared with `main` first.
Do not classify Replit-local commits as expendable by their titles:
`Published your App` checkpoints can contain application deletions or merges,
not just empty publication metadata.

Verify the live application at `wfcrm.replit.app`; do not use a Vercel preview
URL as evidence.

**Why:** The chief-of-staff connector was once present only in Replit release
history; a later GitHub-based release omitted it, including its compatibility
fixes.

**How to apply:** Keep all code changes on GitHub. If the repl has unpushed
commits, get them onto `main` through a reviewed push before the next publish.
