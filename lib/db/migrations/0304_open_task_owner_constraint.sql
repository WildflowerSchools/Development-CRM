-- migrate: schema requires=0303_backfill_open_task_owners.sql
-- SCHEMA CHANGE ONLY. Run only after 0303 reports zero open_tasks_still_unowned.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM tasks
    WHERE status = 'open' AND archived_at IS NULL AND assignee_user_id IS NULL
  ) THEN
    RAISE EXCEPTION 'Cannot add tasks_open_owner_required: open tasks still lack owners';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'tasks'::regclass AND conname = 'tasks_open_owner_required'
  ) THEN
    ALTER TABLE tasks ADD CONSTRAINT tasks_open_owner_required
      CHECK (status <> 'open' OR archived_at IS NOT NULL OR assignee_user_id IS NOT NULL);
  END IF;
END $$;
