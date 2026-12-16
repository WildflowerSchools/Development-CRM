---
status: accepted
last_verified: 2026-12-16
---

# ADR: Reconciliation match groups

## Decision

Reconciliation now models one economic event as an optional **match group** of
bank transactions, QuickBooks records, Stripe payouts/charges, and CRM gifts.
The source records remain immutable, sync-owned evidence. A group stores only
membership, a human note, a whole-group not-fundraising reason, and explicit
fee adjustments where no synced processor source exists.

There is no stored reconciliation status. One shared derivation computes bank,
QuickBooks, and gross-gift totals, subtracts processor/portal fees from the
expected bank total, and returns the primary state plus secondary flags.

## Statuses

In precedence order:

1. `not_fundraising` — the group has a reason.
2. `off_books` — it has gifts only and every gift is payment-exempt.
3. `balanced` — bank equals gross gifts less fees and QuickBooks is either
   gross (a gross donor line) or net (a net booking or gross plus negative fee).
4. `money_no_gift` — a positive bank credit has no gift.
5. `not_booked` — bank and gifts exist but no QuickBooks record.
6. `no_money` — gifts or QuickBooks exist without bank evidence.
7. `out_of_balance` — all remaining total disagreements.

`not_booked` and `coding_mismatch` can also be secondary flags. A QBO to-do is
open only while its group is not booked, out of balance, or coding-mismatched,
unless it was manually dismissed.

Ungrouped source records are implicit one-member groups. The universe is Wells
Fargo bank credits, synced QBO staged-payment lines, active grant gifts, and
the Stripe records attached to explicit groups. Loans are out of scope.

## Fee authority

Stripe and Donorbox fees remain derived from their source rows through Step 4.
`reconciliation_group_adjustments` records portal, DAF, or manual fees with no
source row. It also records a conversion-only `not_fundraising_portion` when a
legacy deposit contains both a fundraising gift and an excluded component: that
positive amount explains additional bank-side money rather than reducing the
gift. A whole-deposit exclusion alongside gifts remains a review item, never an
automatic adjustment. Gift-bound adjustments feed the accounting export; a
group-wide adjustment remains a reconciliation total until the Step 5
retirement makes group fee authority complete.

## What this supersedes

This owner-approved decision supersedes the reconciliation matching model in:

- `adr-bank-spine-money-model.md`
- `adr-unit-gift-pointer.md`
- `adr-source-link-ledger.md`
- `workbench-business-rules.md`
- `proposal-ui2-workbench-actions.md`

Those tables and the existing deposit workbench remain live and unchanged
during the migration. Their historical link facts are conversion inputs, not
the new read authority.

## Conversion and retirement plan

1. Add group tables and read-only derivation/endpoints (this step).
2. Convert old link evidence to groups with an idempotent, reviewable data
   migration. `0298_reconciliation_match_groups_conversion.sql` builds
   connected components across source links, deposit/component facts, payout
   pairs, and unit→gift facts. This preserves multi-deposit gifts and brings
   charge-funded gifts into their Stripe payout group. For databases that ran
   the earlier conversion, `0299_rebuild_reconciliation_match_group_components.sql`
   archives only untouched conversion output and rebuilds it by the same rule.
   Both conversions report exclusion-versus-fundraising conflicts, oversized
   components, and any conversion group preserved because a user changed it.
3. Add match-group writes and move reconciliation work to the approved
   connector workflow.
4. Flip reports and exports to the group derivation after parity verification.
5. Retire old workbench reads and old tables only after verified production
   parity. No old table is removed or altered in this step.

