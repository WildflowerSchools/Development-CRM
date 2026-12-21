---
name: crm-lookup
description: Answer questions from Wildflower's CRM and prepare meeting briefs - who someone is, pipeline, pledge payments due, stale relationships, team tasks, goal progress. Use for any CRM question or "prep me for my meeting".
---

Load crm-basics first.

## Questions

- **Who is this / what's our history?** search_records, then get_person_context with the id. Give role and organization, owner, relationship status, giving to date and open opportunities and pledges (as returned), last few contacts and meetings, open tasks. Link the record. For an email address or website, search_records finds it directly. Name search ignores punctuation and spacing and treats "&" as "and" ("M+T" finds "M&T Bank"), so one search is enough; don't retry with variant spellings of punctuation.
- **One opportunity or pledge:** get_opportunity.
- **My pipeline / the team's pipeline:** list_opportunities (owner "me" by default, a team member's id, or "anyone"; filter by status and stage). Group by stage. Totals only as returned. For worklists use worklist: verbal_no_letter (verbal yes, no letter), committed_unpaid, partially_paid, overdue_fixed_close.
- **Pledge payments due or overdue:** list_expected_payments (from/to; without from, overdue ones are included).
- **Who haven't we talked to:** list_vips with noContactInDays (e.g. 90).
- **Tasks:** list_my_action_items for the person's own; list_action_items for anyone or the team (owner, dueBefore/dueAfter, linked record).
- **Past meetings and notes:** search_meeting_notes (by person, organization, words or date range), then get_meeting_note for one in full.
- **Goal progress:** goal_summary. Quote it; don't recompute.
- **Names of team members, stages, reasons, funds and other allowed values:** list_team_members, list_lookups.

## Meeting prep ("prep me for my 2:00")

1. Find the meeting: the person's calendar if connected, or search_meeting_notes for that date. Resolve each attendee with search_records. If no attendee is in the CRM, say so; the brief can still cover web research.
2. For each CRM attendee: get_person_context, their organization, open opportunities and pledges (list_opportunities with the donor id), last three notes (search_meeting_notes), open tasks (list_action_items with the record id).
3. Web and news search for each non-anonymous person and organization: recent public, professional news only (grants made, role changes, announcements, published interviews). No personal life, home address, family, health or politics. Cite each item with its link and date. Skip anonymous donors entirely.
4. Write a one-page brief: purpose of the meeting, who's coming (one line each), where things stand (opportunities, pledges, last contact), recent news, suggested asks or questions, open tasks to close. Keep it scannable.

Don't write to the CRM during prep unless asked.
