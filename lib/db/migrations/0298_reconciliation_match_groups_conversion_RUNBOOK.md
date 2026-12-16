# Match-group conversion runbook

`0298_reconciliation_match_groups_conversion.sql` is a data conversion. It must
run **after Publish** has applied the 0297 schema and only after the following
preflight counts have been reviewed in the target database. It is additive and
idempotent; it does not alter, archive, or delete legacy evidence.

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

The conversion prints two reports. Save both psql result sets with the release
record: `conversion_counts` gives kept/dropped candidate members by old link
type; `conversion_conflicts` gives each duplicate source record, the kept
most-specific link/group, and every dropped candidate link. A conflict is for
human review, not an automatic move.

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
the printed `conversion_conflicts` report: conflicts are expected historical
ambiguities resolved deterministically by the conversion priority, while this
query detects a broken post-conversion uniqueness invariant. Do not add manual
members until the recorded conflict report has been reviewed.
