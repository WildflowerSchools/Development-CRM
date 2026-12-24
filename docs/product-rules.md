---
status: ratified
last_verified: 2026-12-18
---

# Product rules the owner has set

Business rules decided by the app's owner (Matt) in reviews and feedback
sessions that an agent can't infer from the code. They are normative: where
code disagrees, the code is drift to fix (see the authority order in
`replit.md`). Subsystem detail lives in the linked documents; this file is the
short list. Add a rule here, with its date, when the owner decides one.

## Meetings

- A calendar meeting belongs in the CRM only if **at least one attendee is an
  active person in the CRM** who qualifies. External invitees who aren't in
  the CRM can appear in a meeting's names but never qualify a meeting on their
  own. Never decide by the meeting title. (Dec 1, 2026)
- People who are effectively internal don't qualify a meeting: anyone with a
  current Foundation role, a current role at a Wildflower school, a network-school email
  domain, or an active sync suppression window (an admin can add one to the
  person's record; blank dates mean always). People with a Wildflower staff
  email are suppressed automatically. Field Guide uses different rules; don't
  copy them. (Dec 1, 2026)
- The **organizer counts as an attendee**, even when Google leaves them off the
  invitee list. (Dec 23, 2026)
- Only **Wildflower** schools are effectively internal. People at any other
  school qualify a meeting like anyone else. (Dec 23, 2026)
- The single authority is `artifacts/api-server/src/lib/crmMeeting.ts`. Typed
  or chat meeting notes need a link to a qualifying CRM record. (Dec 15, 2026)
- Meetings that fail the rule are **archived automatically** (reversible), not
  held for review. A meeting a person restores stays restored.
- See [`meeting-notes.md`](meeting-notes.md).

## Ownership and next steps

- Every open task and next step has an owner (enforced in the database since
  migration 0304).
- A task created without an owner goes to the person who created it.
- Unassigned meeting next steps go to the configured fallback owner (today the
  development lead), tagged Unassigned. That person is the default owner for
  research and meeting prep. The meeting host owns the follow-up note.
  (Dec 15, 2026)

## Data safety

- **Archive, never delete.** Records are soft-deleted with `archived_at`;
  hard deletes need a documented, tested exception. Merges of duplicates are
  the one irreversible action, so confirm the pair first.
- The CRM **never writes to QuickBooks**. QuickBooks work becomes a to-do for
  Finance. The CRM is the system of record for gift restrictions; QuickBooks
  holds a simpler representation. (Dec 9, 2026)

## Who sees what

- Roles: `admin`, `team_member`, `finance`, `read_only`. Accounting-changing
  actions need the finance permission.
- **Anonymous donors**: admins and the record's owner see the real name;
  everyone else sees "Anonymous". Only admins and the owner may change the
  anonymous flag; anyone may change a record's owner. Enforced on the server
  (`artifacts/api-server/src/lib/identityVisibility.ts`), never only in the UI. (Dec 2 and Dec 15, 2026)

## Email and the Feed

- The Feed shows only email matched to an active CRM person, organization or
  household. No per-person opt-outs and no "show all". (Dec 9, 2026)
- Staff time shouldn't go to bulk mail. AI curation scans bulk mail for what
  matters (donors, federal funding, policy, research) and puts an unknown
  sender on a human review list only when they are likely worth knowing.
- Adding an address to a person backfills that address's past mail from all
  connected mailboxes.
- Unsent Gmail drafts are not sent mail and never count as contact. (Dec 16, 2026)

## Gifts and categorization

- Seed Fund is a Foundation program making school startup grants, with its own
  goal and balance. Not every startup gift is Seed Fund. "Direct to School" and
  TSNE (fiscal sponsor) record money that never touches the Foundation's books,
  to show a donor's whole relationship.
- "Exclude government" means excluding CSP direct reimbursements of charter
  spending, which don't count toward goals. Indirect government money counts.
- **Money for new expenses**: on an opportunity, pledge or gift, staff can note
  how much of the money must pay for new expenses that aren't in the current
  forecast. It is a dollar amount on each allocation (blank = nobody has said,
  0 = none), never more than the allocation's amount, and separate from
  intended use, restrictions and goal counting. A payment booked against a
  pledge carries its share. (Dec 22, 2026)
  The fiscal year report shows it per row; an unpaid pledge leaves out what its
  payments already carry.
- **Opportunities before the purpose is known**: an open opportunity with no
  allocation, or whose allocation has neither a fund nor a fiscal year, counts
  in the pipeline in the fiscal year of its expected close, as "Fund not
  decided". A rolling close date moves that year with it. With a fund filter on,
  undecided money is shown beside the totals, not in them. Every allocation
  needs a fund before a pledge is finalized. New allocations on an open
  opportunity don't start with a guessed purpose. (Dec 22, 2026)
- Recoding historical allocations is always a separate, careful step.
- See [`crm-to-accounting-workflow.md`](crm-to-accounting-workflow.md) and
  [`funding-arrivals-current-status.md`](funding-arrivals-current-status.md).
- The fiscal year report shows unpaid pledge money that should have been paid
  or falls due in its months, even when the pledge is credited to another
  fiscal year. That money stays out of the goal totals. (Dec 22, 2026)

## The Claude connector and skills

- One endpoint, `/api/integrations/crm/mcp`, with per-person Clerk sign-in.
  Every tool runs as the signed-in user with their role; there is no shared
  token. Users are admins, team members and Finance. (Dec 17, 2026)
- Low-risk writes that stay inside the CRM, Claude just does and reports. It
  asks first for anything that leaves the CRM, such as emailing a donor. The
  connector never sends email.
- Creates with an email or website that matches an existing record return that
  record; a name match only warns. Every create takes a `requestId` so a retry
  is safe.
- When a connector tool changes, update the matching skill in
  [`../claude-skills/`](../claude-skills/README.md) in the same PR. See
  [`integrations/chief-of-staff-mcp.md`](integrations/chief-of-staff-mcp.md).

## Interface conventions

- In pickers, show blocked rows disabled with the reason; never hide them.
- Follow the Wildflower brand guide (`.agents/memory/wildflower-brand-guide.md`).
- Write labels and messages in plain words a fundraiser would use.
- Name search ignores punctuation and spacing, and treats "&" and "and" as
  the same, so "M+T", "M & T" and "M and T" all find "M&T Bank" (Dec 21,
  2026). This holds for the search box, the connector's search_records, and
  the list-page search and pickers for people, organizations and households
  (`lib/searchKeySql.ts`).
