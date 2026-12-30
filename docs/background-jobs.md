---
status: current-status
last_verified: 2026-12-29
---

# Background jobs

Recurring work (Gmail and Calendar sync, Stripe, QuickBooks and Donorbox pulls,
Zoom transcripts, contact history imports, funder scans, conference research,
grant-lead headlines and the nightly sweeps) runs inside the API server.
`artifacts/api-server/src/lib/backgroundJobs.ts` is the one place it registers.
A new job calls `scheduleBackgroundJob`; it does not start its own timer.

## Why an outside timer wakes it

Production is a Replit Autoscale deployment, which gives the server CPU only
while it is answering a request. A job whose timer fired in a quiet moment could
not open a database connection within five seconds and failed. So the GitHub
workflow [`wake-background-jobs.yml`](../.github/workflows/wake-background-jobs.yml)
calls `POST /api/integrations/background-jobs/wake`. The request runs the jobs
that are due, three at a time, and stays open for up to 100 seconds while they
work. The workflow calls again, up to five times, while a job is unfinished.

- **Schedule:** every 10 minutes on weekdays during the day and every 30 minutes
  at night and on weekends. GitHub can start scheduled runs late or skip one.
- **Due** means the job's interval has passed since it last succeeded in this
  server process. A failed job stays due. The jobs' own rules (off-hours windows,
  last-run times, advisory locks) still decide whether there is work to do.
- **The in-process timers remain.** They serve development, and Zoom needs
  retries within seconds of a meeting starting. In production they can still
  fail in a quiet moment; the next wake-up repeats the job.
- **Access:** the endpoint accepts only the token GitHub signs for a workflow on
  this repository's `main` branch (`lib/githubActionsIdentity.ts`). There is no
  secret to set or rotate. The workflow log is public, so the reply holds job
  names only.

## The alert when a sync stops working

`lib/syncAlerts.ts` checks every hour, in production only. When a sync has been
failing for a day, or has not finished a run for a day, it posts to Slack
`#tech-development-crm` and mentions the owner (Matt), and again every week until
the sync works. The syncs that run nightly get
28 hours, so one failed night waits for the next night's try.

- **Covered:** QuickBooks, Stripe, Donorbox, the Airtable schools mirror, Flodesk,
  media mentions, and Gmail and Calendar for each connected active staff account.
  A sync that is switched off or disconnected on purpose is not reported.
- **Not covered:** Zoom transcripts and the other jobs, which keep no record of
  whether their last run worked.
- **Delivery:** a Slack incoming webhook for that channel, in the
  `SLACK_SYNC_ALERT_WEBHOOK_URL` deployment secret. If it is missing or Slack
  refuses the post, the owner gets a CRM task instead. The post leaves out the
  error text, which can quote record data; it links to where the app shows it.
- **State:** each sync's own state row says whether it is failing; `sync_alerts`
  only remembers since when, and when the owner was last told.
- The check is itself a background job. If nothing wakes the server, no alert
  goes out.

## When something looks wrong

- Workflow runs are under Actions → Wake background jobs. "Run workflow" on
  `main` wakes the CRM at once.
- A job under `failed` logged "Background job failed" with its name in the
  deployment logs.
- GitHub switches off scheduled workflows in a public repository after 60 days
  without repository activity. Turn it back on from the same page.
- To stop the wake-ups, disable the workflow there. The jobs go back to their
  timers alone.
