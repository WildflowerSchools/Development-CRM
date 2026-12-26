---
status: runbook
last_verified: 2026-12-26
---

# Conference research scheduler

Production public conference research is scheduled in-process by WFCRM. The
former n8n workflow, **CRM Conference Research Scheduler**, is retired and can
be turned off. WFCRM remains the authority for due windows, queue state, retry
timing, leases, source evidence, speaker proposals, and review decisions.

## Safety boundary

- At startup, production runs one drain after seven minutes plus up to three
  minutes of jitter. After each drain finishes, it schedules the next one six
  hours plus up to ten minutes of jitter later. Each drain performs one bounded
  queue step at a time, waits 15 seconds while work remains, and stops after 25
  steps. The schedule is intentionally not tied to America/Chicago: an Autoscale
  restart or sleep may delay it, and each step derives missed windows when it
  runs. A production wake-up ([background jobs](../background-jobs.md)) also
  drains the queue, on the first call after a restart and then every six hours.
- `CONFERENCE_RESEARCH_IN_APP_SCHEDULER=off` disables only this in-app clock.
  Development retains its existing worker behavior.
- Each bounded step owns the production advisory-lock session for its full
  queue step. A concurrent process returns `busy` rather than stacking work.
- Queue claims, event/window uniqueness, retry backoff, and stale-lease recovery
  remain durable database facts. Replaying a request is safe.
- `POST /api/integrations/conference-research/tick` remains as an optional,
  token-protected manual trigger. It still returns `503` when
  `CONFERENCE_RESEARCH_N8N_AUTH_TOKEN` is absent and returns counts/status only.
  It does not return URLs, prompts, people, evidence, or provider error text.

## Publish and verification

1. Publish the reviewed WFCRM code and confirm `/api/healthz` is healthy.
2. Confirm the deployment logs show the scheduler starting and a completed drain
   with its step count and final status. A queue alert or step-cap log contains
   counts only. A database-connect failure is retried once after 60 seconds;
   failure logs include only a safe category, error constructor name, and code.
3. Turn off the n8n workflow **CRM Conference Research Scheduler** after the
   first six-hour in-app interval has completed successfully.
4. Keep `CONFERENCE_RESEARCH_N8N_AUTH_TOKEN` only if the optional manual
   trigger remains useful; otherwise remove it through the deployment secrets
   UI after n8n is retired.

This schedule only handles current and future due windows. Retroactive research
remains an explicit administrator backfill from the Conferences screen.

## Rotation and recovery

Set `CONFERENCE_RESEARCH_IN_APP_SCHEDULER=off` to stop the in-app clock without
a code change. Repeated scheduler errors or an attention-required/cap log
require inspection of CRM queue state and Replit logs; never copy provider
error text into notifications.
