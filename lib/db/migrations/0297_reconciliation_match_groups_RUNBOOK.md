# Reconciliation match-group foundation runbook

`0297_reconciliation_match_groups.sql` is additive schema only. Publish first so
the production application understands the tables, then apply:

```bash
psql "$PROD_DATABASE_URL" -1 -v ON_ERROR_STOP=1 -f lib/db/migrations/0297_reconciliation_match_groups.sql
```

Do not run the conversion until the schema file has completed successfully. The
separate conversion runbook records its preflight counts and conflict report.
