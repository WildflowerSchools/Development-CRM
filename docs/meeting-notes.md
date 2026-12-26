---
status: ratified
last_verified: 2026-12-01
---

# Meeting-note links

## Which calendar meetings belong in the CRM

The shared `crmMeeting` service owns eligibility for calendar ingestion, meeting
lists, dashboard meeting cards and donor-meeting transcript imports. A meeting
needs at least one actual external participant (an invitee, or the organizer even
when Google leaves them off the invitee list) whose exact email address belongs to
an active CRM person with neither a current Wildflower-school affiliation nor any
email on the admin-managed **Network school email domains** list. A shared
calendar's own address is not a participant. A current affiliation is
`people_entity_roles.current = 'current'`. Only Wildflower schools count; other
schools are ordinary outside organizations. This schema has no direct
organization-to-Wildflower-school link, so an organization with
`entity_type = 'school'` is Wildflower's when its `email_domain` is on that
network list, its name equals the name, long name or short name of a row in the
synced `schools` table, or its name contains the word "Wildflower" (the charter
bodies). Never decide from meeting titles or email text. Any current
Wildflower-school affiliation disqualifies that person as a qualifying attendee,
even if they also have another affiliation; past affiliations do not.
The independent school-domain signal checks **all emails on that person**, not
just the invited address: exact domain after `@`, case-insensitive, without
subdomain or suffix matching. Either signal disqualifies the person; another
external CRM attendee can still qualify the meeting.
The calendar owner, team-user addresses, internal domains
and person suppression windows do not qualify. A known organization domain,
organization-only match, unknown external invitee, title or attendee count is
not sufficient. An external CRM person qualifies regardless of the meeting
title or size; never classify a meeting from its title.

Trip-window calendar rows remain a separate private scheduling/evidence source:
flights and other travel can be retained there without becoming CRM meetings.
Automatic calendar-note transcript capture uses the same rule (no prior gift,
pledge or grant-maker flag is required), retaining its shareability/privacy
requirements. Weekly staff development agendas and
manually authored notes are not auto-synced donor meetings.

Existing and newly disqualified CRM meetings are **automatically archived,
never deleted**. Archive state is derived live by the shared service from the
current attendee/person rule, historical admission, manual archives and explicit
staff restores. No sync cleanup updates or deletes the event, its notes,
attendees, links or tasks. One qualifying staff-calendar copy qualifies the
physical meeting; an incomplete older copy must not produce a false archive.

Meetings → **Archived by rule** (formerly Review inclusion) lists these across
all dates with bounded pages and existing privacy checks, independently of “No
notes needed.” **Restore meeting** saves a staff exception keyed to the physical
meeting in `calendar_event_inclusion_restores`. It remains restored on future
syncs, even if it still fails the rule. Explicitly archiving again clears that
exception and uses the existing manual archive. Manual archives are not undone
by a contact change.

A rule-archived meeting returns automatically as soon as an active qualifying
person/email link exists; no resync is required. Likewise, losing qualification
archives it immediately unless staff restored it. Admission remains historical
preservation metadata, not another eligibility rule: new raw trip-only rows have
NULL admission, and do not become CRM meetings or appear in this archive list.
Restoring a view does not invent qualifying attendees or bypass private-source
rules for automatic transcript capture.

The shared attendee line lists linked CRM people first with record links and
current organizations, followed by remaining external invitees by name/email.
The Meetings page, both dashboard meeting cards and the meeting workspace header
initially show at most four entries, in the server-provided order. **+N more**
expands the full list in place; **Show fewer** collapses it. Each meeting has
independent expansion state, and long email addresses wrap within the row.
This is display-only: all attendees remain available and eligibility is unchanged.
School-affiliated and school-domain CRM people retain their links and organization labels in this
line, but do not qualify a meeting on their own. Another qualifying external CRM
person can still qualify the same meeting. Existing suppression-window and
internal-domain exclusions are unchanged. This refinement is CRM-only and does
not alter Field Guide or general email matching/suppression.
An unmatched external invitee may be displayed but cannot qualify the meeting.
Team attendees remain separately available. Calendar event visibility and
private-note rules are unchanged.

### Release and review

Apply the additive migrations in development before checks. For 0286, production schema
receives one nullable timestamp column with `DEFAULT now()`. The initial column
default records historical admission for existing rows, including through
normal managed Publish; sync explicitly inserts NULL for new trip-only rows.
The idempotent file can also be human-run before publication:

```sh
psql "$PROD_DATABASE_URL" -1 -v ON_ERROR_STOP=1 -f lib/db/migrations/0286_crm_meeting_person_rule.sql
```

The production SQL command is human-run only. The initial default only adds
admission metadata, never changes notes, attendees or other meeting data.
Replaying the migration never fills newer NULLs. If the column already exists
without the reviewed default/initial population, stop for a separately reviewed
recovery instead of guessing which NULLs are historical.
Adding a correct person email association
can make a rule-archived meeting qualify without resync. Historical rows may contain an organizer
in their old attendee array; new ingestion stores human invitees there and the
organizer in `organizer_email`, and the shared rule reads both.
Legacy title/count configuration remains stored for compatibility but no
longer controls calendar ingestion.

#### Reviewed one-time historical archive at Publish

Apply `0289_calendar_meeting_inclusion_restores.sql` to development; managed
Publish adds only the restore-exception table for this change. The historical
archive is the **reviewed code rollout**, not a batch of destructive data writes:
once published, the same live predicate archives all admitted nonqualifying
meetings idempotently. There is no startup backfill, new sync cursor, copied
eligibility SQL or automatic production data-migration command.

**Before publishing**, run this read-only preview from the project root and
review its exact `physical_meetings` and `calendar_rows` counts:

```sh
PROD_DATABASE_URL="$PROD_DATABASE_URL" pnpm --filter @workspace/api-server exec tsx src/scripts/preview-meeting-rule-archives.ts --production
```

It uses the actual shared rule, runs SELECTs in a read-only transaction, returns
aggregate counts only, excludes existing manual archives/restores, and anticipates
0286's historical admission default if that column has not shipped yet. Re-run
immediately before Publish if contact/calendar data changed. The agent may also
compile its parameterized SELECT (`--emit-query`) and run it on the managed
production read replica; no production connection string is exposed.

After Publish, review **Archived by rule** and restore any exceptions. Repeated
Publish or sync does not duplicate archives or erase restore decisions. Removing
or changing a person link can change the count dynamically, by design. The
restore-exception table has no retention job and never rewrites meeting evidence.

The earlier current-school-affiliation refinement is a code-only rollout on the existing
schema: no migration or human-run data backfill is required. The same derived
archive applies immediately after Publish, while existing staff restores remain
visible. Preview the impact before publishing; counts can change with current
affiliations, invitees and restore decisions. Do not use a bulk archive script.

The Dec 23, 2026 change (organizers count; only Wildflower schools are internal)
takes effect on stored meetings as soon as it is published. Past meetings that
calendar sync skipped were never stored: after publishing, run
`0313_reread_calendars_for_meeting_rule.sql` from Data conversions so each
connected calendar is read once more from the start.

Calendar sync reads a connected calendar in full once, through one year ahead,
and after that asks Google only for what changed. It reads in full again when
Google's change marker expires, or when less than 180 days of that year remain,
so that unchanged recurring meetings further out are picked up.

#### Network school domains: admin control and release

An admin opens **`/admin?tab=users` → Users → Network school email domains**
(next to Meeting next steps). **Edit school domains** accepts one bare domain
per line. Add/remove lines and click **Save school domains**. Empty lists are
allowed. Invalid domains, URLs, `@` prefixes and wildcards are rejected.
Both GET and PUT `/api/network-school-email-domains` are admin-only. A save
normalizes/deduplicates the list and records field-level audit history in the
same transaction. GET never seeds or writes.

The separate singleton `network_school_email_domains` is **CRM meeting
qualification only**. It must never feed `internal_email_domains`,
`DEFAULT_INTERNAL_DOMAINS`, mailbox sync suppression or Field Guide behavior.
The internal staff list is still used for:

- Gmail/Calendar matching and permanent staff-person suppression (and its
  suppression-window UI/backfill).
- Meeting attendee staff exclusion.
- Email-message internal-sender labels.
- Correspondent/discovery filtering.
- Sent-email tracking staff-only outreach filtering and awaiting-response
  external-sender filtering.
- Email-intelligence reply-address-change suggestions.

**Publish sequence:** migration
`0292_network_school_email_domains.sql` is additive and applied in development.
Managed Publish creates the table in production, but does **not** run its
128-domain data seed. After Publish, Matt runs the whole reviewed file once
from the repository root, before editing the new list:

```sh
psql "$PROD_DATABASE_URL" -X -1 -v ON_ERROR_STOP=1 -f lib/db/migrations/0292_network_school_email_domains.sql
```

The seed is initial-only (`ON CONFLICT DO NOTHING`): replay preserves subsequent
admin additions/removals and an intentionally empty list. If the admin has
already saved any list, the seed leaves that list alone rather than overwriting
it. No automatic startup seed, production write by an agent, or bulk archive
step is involved. Before the seed, an empty/missing setting adds no domain-based
exclusion; the existing school-affiliation rule still applies. After the seed or
an admin save, the shared predicate takes effect immediately, preserving all
evidence and staff restores. Removing a domain can requalify meetings unless the
person still has a current school affiliation or another exclusion.

Read-only pre-release impact must compare the previous school-affiliation rule
with this same compiled shared predicate using the 128 proposed domains as a
CTE in place of the not-yet-seeded table. Count newly archived physical meetings
only (exclude already rule-archived, manually archived/restored, and unadmitted
trip-only rows). Use small batches on the managed production read replica if
recovery conflicts cancel a large query; never seed production to preview it.

A meeting note is one record, optionally anchored to one synced calendar event, and can be explicitly linked to any number of people, organizations, and households. None of those CRM links is "primary." A calendar-anchored note may have no CRM match yet; a standalone note needs a CRM link or a weekly development agenda.

`meeting_notes.person_ids`, `organization_ids`, and `household_ids` are the authoritative CRM links, following the existing free-form `notes` and `interactions` array pattern. The meeting workspace initially selects all calendar-matched records, lets staff remove incorrect matches or add other records, and never infers an exclusive person-versus-organization choice. A note appears once in each linked record's activity and meeting views. Promoted tasks inherit the complete set of note links.

The former `person_id`, `organization_id`, and `household_id` columns are migration-only compatibility columns. They must not be read or written by the new application. Migration 0272 backfills the arrays from them and removes the old XOR constraint. Their transitional constraint allowance exists only to admit old-app writes between migration and Publish; rerun 0272 immediately after Publish to backfill any such rows. Once that release window is closed and verified, a later cleanup can drop the legacy columns and tighten the constraint to array links or event only.

The calendar event remains the meeting's identity anchor and is unique on `meeting_notes`; linking several CRM records never creates duplicate notes. Calendar sync owns matched-record suggestions, while meeting-note links are staff-editable CRM associations and do not change when a person changes organizations.

## Capture and follow-up tasks

Voice dictation is cleaned for readability without summarizing distinct facts;
if cleanup fails, the original transcription remains available with a visible
`processingWarning` (including after saving/reloading the artifact). Next-step
proposals use the shared Anthropic integration, concurrency limit, and retry
boundary. Only staff notes and source transcripts establish tasks: generated
summaries and earlier generated action items are not evidence of a commitment.
Each proposal must quote source evidence and duplicates are removed. The
task-only extraction action returns at most six explicit commitments; zero
tasks is valid. **Process notes** extends this same extractor and review
workflow to bounded sets of up to 40 tasks, profile additions/corrections,
CRM-grounded answers and post-meeting follow-up proposals.

### AI deadlines and failure isolation

Meeting processing, next-step generation, summaries, voice-note cleanup,
transcription/OCR and follow-up drafts share `withMeetingAI`: a **25-second**
deadline (**120 seconds** for Process notes, whose reply can hold 40 proposals)
includes the shared AI concurrency queue, at most one short rate-limit
retry and response-body reading. Anthropic SDK retries are disabled for these
calls (the shared retry boundary owns retries). The deadline aborts the provider
request; an expired queued job never starts a later generation. Malformed or
truncated proposal JSON is an explicit retryable failure, not an empty success.
An invalid follow-up draft is not replaced with an invented generic email.

Anthropic JSON replies pass through the shared `validatedAIReply` /
`parseAIJSON` boundary. Process notes and task extraction require strict JSON
and validate the entire proposal array with Zod **before grounding or owner
resolution**. Unsupported fields, wrong types, invalid dates and incomplete
profile/email/answer proposals fail validation rather than being silently
dropped. In Process notes, `null` for a field that does not apply counts as
omitted, and the server, not the model, supplies a profile change's current value. Grounding still rejects invented evidence and stale profile values.
Malformed JSON, SDK JSON-decoding failures and schema-invalid output get one
fresh generation attempt inside the **same** deadline (not a new one per
attempt). Authentication failures are not retried. Exhaustion returns
`Meeting processing is unavailable. Your unsaved notes are unchanged; try again.`
Meeting summaries, relationship summaries and opportunity follow-up assessments
use this same safe JSON boundary, retaining their existing no-write/placeholder
failure behavior. Existing task/email-intelligence and trip-evidence tool calls
already consume structured tool input; plain-text headline/email summaries
and the separately validated OpenAI public-web research path do not parse
Anthropic model JSON.

Relationship history uses one read-only database transaction with local
three-second statement / one-second lock limits, released before AI begins.
Profile/reference reads also finish before AI; no DB transaction spans provider
waiting. Owner resolution after generation is sequential and deduplicated.
The shared database pool has a five-second acquisition limit, including waiting
for a free connection, instead of unbounded waits under saturation. Its
connections turn Postgres JIT off: compiling the calendar-event list queries took
4-10 seconds per run and saturated the pool (Dec 22, 2026).

`GET /calendar-events` picks the page's event ids first and only then loads the full
projection for those rows, on one connection at a time. Apply exactly one meeting
inclusion rule per request; each one checks attendees for every candidate row.
With `skipTotal`, it and `GET /email-messages` read rows in date order only until the
page is full (`lib/newestPage.ts`), so the rule runs for the rows shown rather than
the whole table; the total is then a minimum. Use it for any list that does not
need an exact count. The rule looks up a meeting's other calendar copies by
`btrim(gcal_event_id)`; without that index one unfiltered list took over three
minutes in production.

The workspace keeps server error text below the notes after the pending button
resets. Unsaved sources and existing proposals remain intact. Optional dictation
cleanup failure preserves the raw transcript and displays a warning, rather
than discarding a successful transcription or silently claiming cleanup worked.
No content or SDK error payloads are logged: diagnostics contain only stage,
HTTP status (when known), attempt, duration, request ID (when available), error
class and pool counts. Stages distinguish provider/SDK-response parsing, model
JSON parsing, schema validation, authentication and deadline failures. Zod
issues and exception messages are not logged because they can echo sources.

For an explicitly authorized **development-only** real-provider smoke preview:

```bash
NODE_ENV=development pnpm --filter @workspace/api-server exec tsx src/scripts/smoke-meeting-processing-dev.ts --development-only
```

This runs `buildMeetingProposals` (the Process notes core) with synthetic saved
meeting/person fixtures on the configured development database and the real
Anthropic integration. It does not apply proposals, send email or change the
fallback owner. It verifies saved notes remain identical and removes its own
fixtures. It reports only counts/timing, never source text or model output.
Do not run this command in a published environment.

These are code/runtime safeguards only: **no SQL migration, production data
step, secret change or settings change is required**. Matt publishes normally.
The Dec 2 incident confirmed a 65.4-second request ending with `SyntaxError`;
available logs did not establish whether the subsequent broad request stalls
were primary-DB/pool contention or another dependency. Low CPU and responsive
health checks do not establish a blocked event loop. Recovery coincided with a
new build/process; this is correlation, not proof of a trigger or root cause.

### Process notes and review-only drafts

The workspace's **Process notes** button is below the source notes and before
Add task / Draft follow-up email. It previews the current unsaved source text:
processing does not silently save those notes, create tasks, update profiles,
create email drafts in Gmail or send mail. The existing proposal review renders
inline with checkboxes; staff can uncheck proposals, edit them, add missing tasks
and select actual team-user IDs (not free-text assignee names).
Each proposal's title sits on its own full-width row, and its text boxes grow to
show everything they hold.

On automatic Zoom transcript arrival for an eligible, shareable CRM meeting,
the same processor saves **pending review-only proposals** in
`meeting_notes.action_items`, alongside the saved source/summary. This draft
persistence was explicitly approved so proposals survive reloads and are
available to other staff. There is no parallel proposal queue. No suggested
CRM change is applied automatically.

Only linked, visible people/organizations enter profile processing. Supported
profile text fields are details, about/aboutMe, website, LinkedIn and organization
priority-area notes. Each proposal shows **current → new**. Applying uses the
same profile commands and atomic audit as manual editing, with an expected-value
check under the row lock. Unsupported structured changes should be proposed as
review tasks rather than guessed mutations. Questions need quoted CRM evidence
for an answer; otherwise the processor proposes a research/preparation task.
Private mail and private calendar-linked notes are never processing context,
including when the current user owns them.

After a held meeting, the host/calendar owner (or note creator for standalone
notes) owns the follow-up. With missing information, this is a follow-up task
that waits for research/preparation; otherwise a ready-to-review email draft.
Applying an email proposal retains a reviewed draft on the meeting. **Open draft
in mail app** is separate; the user still reviews recipients and sends manually.
Meeting tasks also offer **Draft follow-up**, using the existing meeting draft
action once prerequisites are ready. There is no automatic sending.

Each selected proposal has a stable ID. Repeating Apply returns its existing
receipt/task rather than creating a duplicate. Each task and profile mutation
is audited through the shared app path. A batch can partially succeed if a
later item is refused; the UI reports that explicitly and retries keep completed
receipts. Changed notes/links require reprocessing before applying an unsaved
preview. Staff edits, applied proposals and linked tasks survive transcript
refreshes.

### Ownership and slipping next steps

Applied meeting steps require an active writable team owner. Unknown owners,
especially research/preparation, use **Admin → Users → Meeting next steps →
Unassigned next steps go to**, initially Erica Cantoni. The default resolves one
active account by exact name; absent/ambiguous matches fail explicitly.
Changing the setting never silently reassigns existing work.

Tasks assigned by this safety net appear in the fallback owner's ordinary open
tasks with **Unassigned — fallback owner**, separately from their actual owner
ID. Confirm/reassign clears the review flag. Clearing a meeting-task owner
routes it back to the configured fallback rather than leaving it orphaned.
Task promotion, the legacy review dialog and agenda assignment all use the
same task write boundary and record the source meeting note.

One shared SQL rule marks an open/waiting meeting step as slipping when its due
date is before today in Chicago, or it has no due date and is at least seven
days old. The owner's dashboard queries these separately so undated work is
not lost behind ordinary pagination. The existing create/reopen weekly-agenda
boundary includes them in **Meeting next steps needing review**, with idempotent
task links. It creates no extra tasks or nightly proposal pipeline. Private
meeting sources are excluded from the shared agenda.

### Release and reviewed historical backfill

`0287_meeting_next_step_ownership.sql` prepares the additive development schema:
one fallback-owner configuration table; nullable task source-note FK; a
non-null/default-false assignment-review flag; source index and owner-required
check. Managed Publish carries this schema to production. There is no startup
data migration.

After publishing, Matt reviews and runs the separate idempotent data step from
the repository root:

```sh
psql "$PROD_DATABASE_URL" -1 -v ON_ERROR_STOP=1 -f lib/db/migrations/0288_backfill_unassigned_meeting_steps.sql
```

This is **not automatic and has not been run in production by the agent**.
It respects an existing configured fallback, otherwise resolves Erica uniquely;
links already-promoted meeting tasks, assigns only unowned ones, and turns
pending unnamed/unowned meeting action items (including eligible old Tom Weber
next steps) into fallback-owned tasks with receipts and audit. Assigned tasks
keep their owners. It excludes private meetings and non-task proposals and
preserves the original note creation date on newly
backfilled historical tasks so undated old work is immediately flagged as
slipping rather than receiving a new seven-day grace period. It reports
aggregate counts, and is a no-op on replay. Missing/conflicting promoted links,
possible unlinked task duplicates, invalid dates or ambiguous fallback identity
stop and roll back the entire file. Historical generic tasks without a reliable
meeting link cannot safely be guessed; review and explicitly link those before
rerunning. Rehearsal tests run the exact file twice against isolated temporary
tables, not production or constituent records.

Meeting summaries and follow-ups use the closing exchange to reconcile earlier
requests, outcomes, and ownership. A funder's volunteered next step belongs in
the summary with its scope. Suggested tasks cover the CRM team's commitments.
For linked donors, analysis uses a bounded sample of shared email and earlier
meetings, notes, and interactions. Private mail and private calendar-linked
notes are excluded. History can clarify the relationship or what has already
been shared. Meeting source material establishes new commitments.

**Regenerate summary** on a saved donor meeting uses its source material and
optional reviewer observations. It refreshes the summary and suggested action
items, preserving linked tasks and action items marked as staff-edited. Review
observations apply to that run. Regeneration does not create tasks or send mail.

Opportunity follow-ups distinguish Wildflower deliverables, funder-owned
commitments, and material already shared. Meeting suggestions reconcile the
closing discussion and relevant shared email, then staff can track them on an
opportunity. The read status of shared material is independent of delivery.
The optional Wildflower deliverable starts a waiting item's check-in clock on
its recorded send date. The internal check-in uses a 14-day default and is
independent of the funder's agreed date. The point person sees due check-ins
on the dashboard. The app reviews subsequent shared replies in a linked email
thread for explicit resolutions and allows staff to record a check-in, resolve
the item, or reopen it. Meeting briefings include the tracked state.

The meeting workspace opens upcoming meetings with their briefing available
and past meetings with the saved summary and action items in view. Typed
notes, photos, dictation, recordings, and saved or added transcripts share
one source section. The Calendar link opens the original invitation.

On synced calendar meetings, attendance uses named speakers in saved timed
captions. Strong name matches identify invitees, and unmatched speaker names
are shown for review. An invitee with no speaking cue stays unconfirmed.
CRM absence edits take precedence and survive calendar sync.

The legacy Save-and-generate-tasks dialog saves the current source notes silently; Process notes previews do not. The independent Save
notes action keeps its save notification. The review dialog uses wrapped task
text, expands on desktop, fits mobile, and blocks repeated confirmation while
creation is pending. The Meetings owner filter is stored for each CRM account
in browser storage until the user changes it.

## Weekly development meetings

Meetings → Weekly development meetings opens a shared agenda for the selected
Chicago calendar week. The occurrence uses the regular meeting note with a
unique week as its anchor. It can exist before any CRM donor or synced
calendar event is attached. Staff can reorder and run the agenda, add public
findings or shared Grant Leads, pick donors, and record item-level notes and
decisions. The donor panel shows the relationship owner, open asks and
pledges, recent interactions, and open tasks.

Agenda tasks use regular CRM tasks. Staff choose the assignee and may set a
due date. Pending or deferred discussion items and their open tasks carry
forward to the next agenda, with prior decisions retained in history. Staff
can filter meeting history by donor and review linked task statuses.
Concurrent edits are checked against the saved agenda item revision.

Staff can paste or upload a transcript into the occurrence to generate a
summary and proposed next steps. The existing summary-only privacy preference
still controls raw transcript retention. Suggestions from saved discussion
notes use the existing evidence-based task proposal workflow. Staff choose
the agenda item and assignee before creating a task. The
[Zoom transcript integration](zoom-integration.md) imports transcripts
automatically for the configured development series and matched donor calls
once enabled.

Apply database migration 0279 after 0272 and before publishing the app that
opens development agendas. Migration 0279 extends the meeting note anchor
constraint and creates the agenda and funder scan tables. Keep the 0279
constraint in place for existing weekly agendas.

## Weekly development meetings

Open the weekly agenda from Team Operations. The same meeting URLs continue to
serve upcoming and historical agendas. Standing check-ins come first, followed
by discussion and decisions. New agendas follow National Development's
Talkspirit sequence of team check-in, standing checklists, development metrics,
and project updates. The checklist includes reminders at their existing
weekly, twice-monthly, monthly, and quarterly cadences.
When a week is created or its current or upcoming agenda is reopened,
unfinished discussion items and items with open tasks are carried from the
previous agenda, including work added after the next week was first opened. Their discussion notes, donor and
finding links, and open task references follow them. The prior agenda keeps its
own decisions and remains linked from the new item. Each week has one shared
agenda. Reopening it keeps one copy per carried item and respects removals.

Mark complete records that an item was discussed. Remove from agenda is
available for items without saved notes, decisions, or tasks.
