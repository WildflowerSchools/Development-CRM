-- Rebuild untouched 0298 conversion output using the connected-component rule.
--
-- Run after 0297 and 0298. This script deliberately rebuilds only conversion
-- groups that no person has touched: the group has no actor stamps, no
-- human-added active member, no fee adjustment, and no QBO to-do. Every other
-- converted group is preserved and reported below. Use psql -1 so the archive
-- and recreated graph are one transaction.

CREATE TEMP TABLE reconciliation_match_component_rebuild_targets ON COMMIT DROP AS
SELECT g.id
FROM reconciliation_groups g
WHERE g.id LIKE 'rmg\_%' ESCAPE '\'
  AND g.archived_at IS NULL
  AND g.created_by_user_id IS NULL
  AND g.updated_by_user_id IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM reconciliation_group_members m
    WHERE m.group_id = g.id
      AND m.archived_at IS NULL
      AND m.created_by_user_id IS NOT NULL
  )
  AND NOT EXISTS (
    SELECT 1
    FROM reconciliation_group_adjustments adjustment
    WHERE adjustment.group_id = g.id AND adjustment.archived_at IS NULL
  )
  AND NOT EXISTS (
    SELECT 1
    FROM qbo_todo_items todo
    WHERE todo.group_id = g.id
  );

CREATE TEMP TABLE reconciliation_match_component_preserved_groups ON COMMIT DROP AS
SELECT
  g.id,
  CASE
    WHEN g.created_by_user_id IS NOT NULL OR g.updated_by_user_id IS NOT NULL
      THEN 'group_metadata_changed'
    WHEN EXISTS (
      SELECT 1 FROM reconciliation_group_members m
      WHERE m.group_id = g.id AND m.archived_at IS NULL AND m.created_by_user_id IS NOT NULL
    ) THEN 'human_member_added'
    WHEN EXISTS (
      SELECT 1 FROM reconciliation_group_adjustments adjustment
      WHERE adjustment.group_id = g.id AND adjustment.archived_at IS NULL
    ) THEN 'adjustment_added'
    WHEN EXISTS (
      SELECT 1 FROM qbo_todo_items todo WHERE todo.group_id = g.id
    ) THEN 'qbo_todo_added'
    ELSE 'not_a_converted_group'
  END AS reason
FROM reconciliation_groups g
WHERE g.id LIKE 'rmg\_%' ESCAPE '\'
  AND g.archived_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM reconciliation_match_component_rebuild_targets target
    WHERE target.id = g.id
  );

-- The graph rebuild must not pull a member away from a preserved group. Its
-- component is skipped and appears in the report through the preserved group.
CREATE TEMP TABLE reconciliation_match_conversion_blocked_sources (
  source_type text NOT NULL,
  source_id text NOT NULL,
  PRIMARY KEY (source_type, source_id)
) ON COMMIT DROP;

INSERT INTO reconciliation_match_conversion_blocked_sources (source_type, source_id)
SELECT m.source_type::text, m.source_id
FROM reconciliation_group_members m
JOIN reconciliation_match_component_preserved_groups preserved ON preserved.id = m.group_id
WHERE m.archived_at IS NULL;

UPDATE reconciliation_group_members member
SET archived_at = now()
FROM reconciliation_match_component_rebuild_targets target
WHERE member.group_id = target.id AND member.archived_at IS NULL;

UPDATE reconciliation_groups group_row
SET archived_at = now()
FROM reconciliation_match_component_rebuild_targets target
WHERE group_row.id = target.id AND group_row.archived_at IS NULL;

-- 0298 owns the component construction so fresh databases and rebuilt
-- conversions are guaranteed to use identical graph rules.
\ir 0298_reconciliation_match_groups_conversion.sql

SELECT 'preserved_groups' AS report, id, reason
FROM reconciliation_match_component_preserved_groups
ORDER BY id;
