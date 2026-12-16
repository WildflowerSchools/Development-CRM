# Match-group excluded-portion conversion runbook

This repair follows the 0298 connected-component conversion. It explains an
excluded component on a mixed fundraising deposit as an explicit
`not_fundraising_portion` adjustment. A whole-deposit exclusion that conflicts
with fundraising gifts is retained as a `needs_review_exclusion_with_gift`
review item; it is never adjusted automatically.

The first command adds PostgreSQL enum values and **must not** use `-1`.
The second command is idempotent and runs as one transaction.

From the repository root, after Publish:

```bash
psql "$PROD_DATABASE_URL" -v ON_ERROR_STOP=1 -f lib/db/migrations/0300_reconciliation_match_group_adjustment_enums.sql
psql "$PROD_DATABASE_URL" -1 -v ON_ERROR_STOP=1 -f lib/db/migrations/0301_reconciliation_match_group_exclusion_portions.sql
```

Save the three reports emitted by 0301:

- `conversion_adjustments_by_reason`
- `needs_review_exclusion_with_gift`
- `preserved_conversion_groups`

The migration only considers untouched `rmg_` conversion groups. It leaves
groups with human metadata, human members, non-conversion adjustments, or QBO
to-do items unchanged.
