# Match-group conversion runbook

`0298_reconciliation_match_groups_conversion.sql` is a data conversion. It must
run **after Publish** has applied the 0297 schema and only after the following
preflight counts have been reviewed in the target database:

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

Then record the result and unresolved conflicts:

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

The partial unique index should make the final query empty. Candidate source
rows skipped by the conversion were already assigned by a more-specific prior
conversion pass; review these against the old source-link/component rows before
adding any manual group membership in a later step. This conversion never
modifies old tables.
