---
name: Scheduled conference research safety
description: Ownership and failure boundaries for overlapping one-shot conference research runs.
---

The process that actually works on conference research must own its database advisory lock for the full run. A separate supervising process can enforce a hard deadline, but it must not be the sole lock owner.

**Why:** A supervisor can die or lose its database session while its child keeps processing. If the lock disappears, another scheduled invocation can reclaim a live but older lease after the stale-lease interval and discard the original worker's result.

**How to apply:** Keep the lock in the worker process, fail on lock-session loss, and give the worker its own hard deadline before the platform's job timeout. Preserve row leases and unique window keys as the separate protection for individual requests. A killed worker leaves its durable request for later stale-lease recovery.

## Production clock

Production's in-app clock drains the queue by repeatedly invoking the same
single-step function that acquires the advisory lock. It never wraps several
steps in a supervisor-owned lock.

**Why:** autoscaled instances may overlap, restart, or sleep. Per-step lock
ownership keeps an old worker from continuing after a supervisor loses its
session, while durable queue state safely handles delayed intervals.

**How to apply:** Keep production drains production-gated and independently
bounded; stop on busy or alert conditions, wait briefly only when more work is
reported, and log counts rather than research content. On a thrown step, log
only a safe category plus error constructor/code; retry `db_connect` once after
60 seconds, but stop immediately for schema or unexpected failures. Schedule
the next production drain after the current one finishes, with jitter, rather
than aligning a fixed interval with other startup-time schedulers.