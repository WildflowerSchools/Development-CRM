# Fundable project activity links

Migration `0295_fundable_project_activity_links.sql` adds nullable
`fundable_project_ids text[]` columns and GIN indexes to `notes` and `tasks`.
It is additive and does not rewrite or remove existing activity records.

## Release order

1. Publish the application so the production schema receives the additive
   columns and indexes.
2. From the repository root, run:

   ```bash
   psql "$PROD_DATABASE_URL" -1 -v ON_ERROR_STOP=1 -f lib/db/migrations/0295_fundable_project_activity_links.sql
   ```

The migration is idempotent. There is no backfill: project activity begins when
users link new notes and tasks, while the project page also includes activity
already linked to the project's prospect opportunities.
