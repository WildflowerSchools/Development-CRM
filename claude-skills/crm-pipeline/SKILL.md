---
name: crm-pipeline
description: Move fundraising work through Wildflower's CRM - create and update opportunities, mark lost or dormant, record verbal commitments, record signed pledges with allocations and schedule, change payments, close awards, revert to an opportunity. Use whenever someone asks to change an ask, stage, commitment or pledge.
---

Load crm-basics first.

## Opportunities

- **New opportunity:** find the donor. Check list_opportunities (owner "anyone", the donor's id) for an open one; if it exists, ask whether to update it instead. create_opportunity needs exactly one donor (person, organization or household), an owner (default the person asking), stage, ask amount if known, projected close date. Allowed values come from list_lookups.
- **Update:** update_opportunity for stage, amount, projected close, owner ("hand it to Shaniqua" means owner = her id from list_team_members). Report old → new.
- **Lost / gone quiet:** update_opportunity with lossType "lost" (plus lossReason) or "dormant", and actualCompletionDate (default today). **Reopen** by clearing lossType (null).
- **Duplicate or mistaken opportunity:** archive_opportunity (restorable).

## Commitments and pledges, in order

1. **Verbal yes:** record_verbal_commitment with amount and expected timing.
2. **Signed letter in hand:** record_signed_pledge in one step: a link to the letter (Google Drive or similar) and its filename, amount, date, allocations (fund and purpose, adding up to the amount) and expected payments (adding up too). Ask for anything missing ("Where's the letter?", "How should it be split?", "When are the payments?"). You can't upload a file through the connector; ask for a link. The server checks the totals; if it refuses, say why.
3. **Finalizing an existing pledge** that already has its letter: finalize_pledge.
4. **Change after finalizing:** single changes (update_pledge_allocation, update_pledge_expected_payment, create_*) must keep totals right. To restructure, use replace_pledge_allocations or replace_pledge_expected_payments with the full new set. A closed fiscal year can't change.
5. **Undo a commitment recorded by mistake:** revert_to_opportunity is admin-only and needs a stage, projected close date and reason. If the person isn't an admin, say an admin needs to do it.

## Gifts

"Convert to a gift" or "they're giving $X": record the commitment (steps 1-2). The gift itself is created in reconciliation when the money arrives. Say so.

## Finance only

close_award and reopen_award (cost-reimbursement awards) are for Finance and admins. If someone else asks, say Finance needs to do it.
