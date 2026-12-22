---
name: crm-pipeline
description: Move fundraising work through Wildflower's CRM - create and update opportunities, mark lost or dormant, record verbal commitments, record signed pledges with allocations and schedule, change payments, close awards, revert to an opportunity. Use whenever someone asks to change an ask, stage, commitment or pledge.
---

Load crm-basics first.

## Opportunities

- **New opportunity:** find the donor. Check list_opportunities (owner "anyone", the donor's id) for an open one; if it exists, ask whether to update it instead. create_opportunity needs exactly one donor (person, organization or household), an owner (default the person asking), stage, ask amount if known, projected close date. Allowed values come from list_lookups.
- **Don't know what the money is for yet?** Don't add an allocation and don't guess a fund. The full ask counts in the pipeline as "Fund not decided", in the fiscal year of the projected close, so set the close date (or the fiscal year on an allocation) with care. Add the fund once it is known; it is required before a pledge is finalized.
- **Update:** update_opportunity for stage, amount, projected close, owner ("hand it to Shaniqua" means owner = her id from list_team_members). Report old → new.
- **Lost / gone quiet:** update_opportunity with lossType "lost" (plus lossReason) or "dormant", and actualCompletionDate (default today). **Reopen** by clearing lossType (null).
- **Duplicate or mistaken opportunity:** archive_opportunity (restorable).

## Commitments and pledges, in order

1. **Verbal yes:** record_verbal_commitment with amount and expected timing.
2. **Signed letter in hand:** record_signed_pledge in one step: a link to the letter (Google Drive or similar) and its filename, amount, date, allocations (every one needs a fund, plus purpose, adding up to the amount) and expected payments (adding up too). Ask for anything missing ("Where's the letter?", "How should it be split?", "When are the payments?"). You can't upload a file through the connector; ask for a link. The server checks the totals; if it refuses, say why.
3. **Finalizing an existing pledge** that already has its letter: finalize_pledge.
4. **Change after finalizing:** single changes (update_pledge_allocation, update_pledge_expected_payment, create_*) must keep totals right. To restructure, use replace_pledge_allocations or replace_pledge_expected_payments with the full new set. A closed fiscal year can't change.
5. **Undo a commitment recorded by mistake:** revert_to_opportunity is admin-only and needs a stage, projected close date and reason. If the person isn't an admin, say an admin needs to do it.

## Money for new expenses

When someone says part of the money must pay for new expenses that aren't in the current forecast ("$40k of this is for a new hire we haven't budgeted"), set newExpenseAmount on the allocation it belongs to (update_pledge_allocation, create_pledge_allocation, record_signed_pledge, or in the full set for replace_pledge_allocations, which clears it if left out). It is a dollar amount, never more than the allocation's amount. 0 means none; blank means nobody has said, so don't enter 0 as a guess. It doesn't change intended use, restrictions or goals. Payments booked against a pledge carry their share. On a gift already in the CRM, edit the allocation on the gift's page; the connector can't change it.

## Gifts

"Convert to a gift" or "they're giving $X": record the commitment (steps 1-2). The gift itself is created in reconciliation when the money arrives. Say so.

## Finance only

close_award and reopen_award (cost-reimbursement awards) are for Finance and admins. If someone else asks, say Finance needs to do it.
