# Claude skills for the CRM connector

Skills that teach Claude how to work this CRM through the per-person connector (`/api/integrations/crm/mcp`). They name the connector's real tools, so update them when tools change.

- `crm-basics`: ground rules and vocabulary; every other skill loads it first.
- `crm-lookup`: questions and meeting prep.
- `crm-pipeline`: opportunities, commitments, pledges, awards.
- `crm-donor-update`: notes, profile fields, contact details, households, new people.
- `crm-meeting-intake`: transcripts and notes into meeting notes, next steps and a follow-up draft.
- `crm-admin-cleanup`: duplicates and merges (admins only).
- `crm-reconciliation`: a reconciliation session over match groups (gaps, proposed fixes, QuickBooks to-dos).

To roll out to staff, an organization owner uploads each folder as a zip in claude.ai organization settings (Skills), so everyone with the connector gets them.

When a connector tool is added, renamed or changes behavior, update the skills that name it in the same pull request.
