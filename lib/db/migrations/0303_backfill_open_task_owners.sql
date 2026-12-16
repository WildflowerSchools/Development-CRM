-- migrate: data
-- DATA CHANGE ONLY. Run after the application is published and before 0304.
-- Idempotently assigns open, non-archived tasks with no owner.
WITH audit_actors AS (
  SELECT DISTINCT ON (entity_id)
    entity_id,
    actor_user_id
  FROM audit_log
  WHERE entity_type = 'task'
    AND actor_user_id IS NOT NULL
  ORDER BY entity_id, created_at ASC
),
updated AS (
  UPDATE tasks t
  SET assignee_user_id = COALESCE(
        t.created_by_user_id,
        (SELECT aa.actor_user_id FROM audit_actors aa WHERE aa.entity_id = t.id),
        (SELECT assignee_user_id FROM meeting_next_step_settings WHERE id = 'singleton')
      ),
      updated_at = now()
  WHERE t.status = 'open'
    AND t.archived_at IS NULL
    AND t.assignee_user_id IS NULL
    AND COALESCE(
      t.created_by_user_id,
      (SELECT aa.actor_user_id FROM audit_actors aa WHERE aa.entity_id = t.id),
      (SELECT assignee_user_id FROM meeting_next_step_settings WHERE id = 'singleton')
    ) IS NOT NULL
  RETURNING t.id
)
SELECT count(*) AS open_tasks_assigned FROM updated;

SELECT count(*) AS open_tasks_still_unowned
FROM tasks
WHERE status = 'open' AND archived_at IS NULL AND assignee_user_id IS NULL;
