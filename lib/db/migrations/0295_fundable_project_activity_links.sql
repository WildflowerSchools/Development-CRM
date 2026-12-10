-- Add durable project links to notes and tasks.
-- This is additive and nullable: existing activity remains unchanged.
-- Apply from the repository root after Publish:
-- psql "$PROD_DATABASE_URL" -1 -v ON_ERROR_STOP=1 -f lib/db/migrations/0295_fundable_project_activity_links.sql

ALTER TABLE notes
  ADD COLUMN IF NOT EXISTS fundable_project_ids text[];

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS fundable_project_ids text[];

CREATE INDEX IF NOT EXISTS notes_fundable_project_ids_gin_idx
  ON notes USING gin (fundable_project_ids);

CREATE INDEX IF NOT EXISTS tasks_fundable_project_ids_gin_idx
  ON tasks USING gin (fundable_project_ids);
