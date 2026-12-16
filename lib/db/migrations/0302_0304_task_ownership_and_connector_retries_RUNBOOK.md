# Task ownership and connector retry migrations

Do not run these migrations before Publish. They are intentionally separated:

1. `0302_connector_request_id_schema.sql` — **schema**: creates the connector
   retry ledger. It is additive and can be applied before or after Publish.
2. `0303_backfill_open_task_owners.sql` — **data**: assigns open unowned tasks
   to `created_by_user_id`, then their earliest task audit actor, then the
   meeting-next-step fallback owner. Review that it reports zero remaining rows.
3. `0304_open_task_owner_constraint.sql` — **schema**: adds the owner check
   for open, non-archived tasks only after the backfill has no remaining rows.

Run each after Publish from the repository root:

```bash
psql "$PROD_DATABASE_URL" -1 -v ON_ERROR_STOP=1 -f lib/db/migrations/0302_connector_request_id_schema.sql
psql "$PROD_DATABASE_URL" -1 -v ON_ERROR_STOP=1 -f lib/db/migrations/0303_backfill_open_task_owners.sql
psql "$PROD_DATABASE_URL" -1 -v ON_ERROR_STOP=1 -f lib/db/migrations/0304_open_task_owner_constraint.sql
```
