# Match-group conversion runbook

`0298_reconciliation_match_groups_conversion.sql` is a data conversion. It must
run **after Publish** has applied the 0297 schema and only after the following
preflight counts have been reviewed in the target database. It is additive and
idempotent; it does not alter, archive, or delete legacy evidence. It builds
connected components from the legacy links rather than selecting one winning
link per record.

```sql
SELECT
  (SELECT count(*) FROM stripe_payouts WHERE bank_deposit_id IS NOT NULL) AS payout_pairs,
  (SELECT count(*) FROM bank_deposit_components) AS deposit_components,
  (SELECT count(*) FROM payment_units WHERE gift_id IS NOT NULL) AS gift_tied_units,
  (SELECT count(*) FROM reconciliation_group_members WHERE archived_at IS NULL) AS existing_active_members;
```

Apply idempotently from the repository root:

```bash
psql "$PROD_DATABASE_URL" -1 -v ON_ERROR_STOP=1 -f lib/db/migrations/0298_reconciliation_match_groups_conversion.sql
```

The conversion prints three reports. Save all psql result sets with the release
record: `conversion_counts` gives graph edges by old link type;
`conversion_conflicts` gives only exclusion-versus-fundraising-gift
contradictions, retaining the fundraising component and reporting the dropped
exclusion annotation; `large_components` lists any component above 50 members
with a source-type count. A conflict is for human review, not an automatic
move.

Then verify the persisted result:

```sql
SELECT source_type, count(*) AS active_members
FROM reconciliation_group_members
WHERE archived_at IS NULL
GROUP BY source_type
ORDER BY source_type;

SELECT source_type, source_id, count(*) AS active_members
FROM reconciliation_group_members
WHERE archived_at IS NULL
GROUP BY source_type, source_id
HAVING count(*) > 1;
```

The partial unique index makes the final query empty. That is different from
the printed `conversion_conflicts` report: conflicts are preserved
exclusion-versus-fundraising contradictions, while this query detects a broken
post-conversion uniqueness invariant. Run 0299 immediately after 0298 when
upgrading a database that previously ran the original priority-based 0298
conversion.
