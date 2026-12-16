# Match-group connected-component rebuild runbook

`0299_rebuild_reconciliation_match_group_components.sql` corrects the initial
0298 conversion by treating all legacy links as one evidence graph. It joins a
gift paid through several payment units to all of its deposits and joins the
gifts for a Stripe payout's charges to that payout group.

It runs only after Publish has applied the match-group schema and after 0298.
The migration changes no legacy evidence. It archives and rebuilds only active
conversion groups (`rmg_…`) that have no user metadata, user-added members,
adjustments, or QBO to-do items. It emits `preserved_groups` for every
conversion group it deliberately leaves untouched.

## Preflight

From the repository root, first confirm the previous conversion exists and
record the number of groups that will be preserved:

```sql
SELECT
  count(*) FILTER (WHERE id LIKE 'rmg\_%' ESCAPE '\' AND archived_at IS NULL) AS active_converted_groups,
  count(*) FILTER (
    WHERE id LIKE 'rmg\_%' ESCAPE '\'
      AND archived_at IS NULL
      AND (
        created_by_user_id IS NOT NULL
        OR updated_by_user_id IS NOT NULL
        OR EXISTS (
          SELECT 1 FROM reconciliation_group_members m
          WHERE m.group_id = reconciliation_groups.id
            AND m.archived_at IS NULL
            AND m.created_by_user_id IS NOT NULL
        )
        OR EXISTS (
          SELECT 1 FROM reconciliation_group_adjustments a
          WHERE a.group_id = reconciliation_groups.id AND a.archived_at IS NULL
        )
        OR EXISTS (SELECT 1 FROM qbo_todo_items t WHERE t.group_id = reconciliation_groups.id)
      )
  ) AS preserved_converted_groups
FROM reconciliation_groups;
```

## Apply

Use `-1`: the migration archives the eligible conversion output and recreates
the connected components in one transaction. Do not use this command until
Publish has applied the schema.

```bash
psql "$PROD_DATABASE_URL" -1 -v ON_ERROR_STOP=1 -f lib/db/migrations/0299_rebuild_reconciliation_match_group_components.sql
```

Save the four report result sets:

- `conversion_counts` — edge count by legacy relationship type.
- `conversion_conflicts` — only exclusion-versus-fundraising-gift
  contradictions, including the kept fundraising component and dropped
  exclusion annotation.
- `large_components` — every component over 50 members, with source-type
  counts.
- `preserved_groups` — converted groups that contained human changes and were
  intentionally not rebuilt.

## Verify

```sql
SELECT source_type, source_id, count(*) AS active_members
FROM reconciliation_group_members
WHERE archived_at IS NULL
GROUP BY source_type, source_id
HAVING count(*) > 1;

SELECT
  count(*) FILTER (WHERE id LIKE 'rmg_cc_%' AND archived_at IS NULL) AS active_component_groups,
  count(*) FILTER (WHERE id LIKE 'rmg_%' AND archived_at IS NOT NULL) AS archived_conversion_groups
FROM reconciliation_groups;
```

The first query must return no rows. Review every `conversion_conflicts`,
`large_components`, and `preserved_groups` row before treating the rebuilt
groups as parity-verified.
