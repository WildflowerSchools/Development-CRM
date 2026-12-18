# Wildflower Fundraising CRM — Agent Operating Guide

## Purpose

Wildflower CRM is the fundraising system of record for pipeline, commitments,
payments, donor communications, and financial reconciliation, replacing Copper.
The monorepo uses TypeScript, React/Vite, Express 5, PostgreSQL/Drizzle, Clerk,
OpenAPI/Orval, and pnpm workspaces.

This file is the stable operating contract for coding agents. Keep it short. Put
subsystem design, implementation status, and troubleshooting detail in the linked
documents rather than expanding this file.

## Start every task this way

1. Read [`AGENTS.md`](AGENTS.md) (objectives and ways of working), then this file.
2. Read [`docs/README.md`](docs/README.md) and the canonical document for the
   subsystem being changed.
3. Inspect the current diff, the relevant schema, and the relevant API contract
   before proposing code.
4. State, briefly: the concept being changed; its current authoritative
   representation; the shared mutation or derivation boundary; the smallest
   relevant tests.
5. Only then edit code.

Do not load the entire `.agents/memory/` directory. Start with
[`.agents/memory/MEMORY.md`](.agents/memory/MEMORY.md), then read only the topic
files relevant to the task.

## Authority order

When sources disagree, use this order and surface the conflict instead of guessing:

1. The user's explicit instruction for the task.
2. Canonical business-rule documents identified in `docs/README.md`.
3. Ratified architecture decisions and current implementation-status documents.
4. Drizzle schema (`lib/db/src/schema/`) and database constraints for the current
   physical model.
5. `lib/api-spec/openapi.yaml` for the public API contract.
6. Shared domain services and derivation modules.
7. Route and UI implementations.
8. `.agents/memory/` implementation lessons.
9. Historical documents and deprecated code.

Schema and code describe what exists. Business-rule and architecture documents
describe what should exist. When those differ, do not silently treat the current
implementation as the intended design — record the gap in the subsystem's
current-status document.

## Non-negotiable invariants

1. **Contract first.** Change `lib/api-spec/openapi.yaml`, regenerate, then
   implement. Never hand-edit generated files.
2. **Header plus allocations.** Opportunity/pledge and gift/payment headers hold
   identity and lifecycle facts. Scope, recipient, fiscal year, restriction,
   intended use, project, region, and sub-amount live on allocation rows.
3. **One authority per derived fact.** Lifecycle, reconciliation, totals, and
   completeness are derived once. Do not add stored status columns, copied SQL
   CASE expressions, route-local derivations, or frontend fallback heuristics for
   facts that already have an authority. Opportunity status is fully derived; the
   user-set lifecycle inputs are `loss_type` (`dormant`/`lost`) and — on
   cost-reimbursement pledges only — the finance-permitted Close-award action
   (`award_closed_at` + `award_close_reason`), the sole completion path for that
   disbursement model (paid ≥ ceiling never auto-completes it).
4. **Donor XOR.** Every opportunity and gift has exactly one organization,
   individual, or household donor — enforced at the DB, the API, and on merged
   PATCH state.
5. **Loan and revenue remain separate.** `loan_or_grant` is the sole persisted
   classification. `gifts_and_payments.type` and the legacy `fundraising_category`
   model are retired and must not be revived.
6. **Canonical money relationships.** Reconciliation match groups are the
    canonical relationship model and derive their status once from immutable
    bank, QBO, Stripe, and CRM-gift evidence (see
    [`docs/adr-match-groups.md`](docs/adr-match-groups.md)). The previous
     bank-spine links below are **conversion-only history until Step 5**; do not
     treat them as current matching authority, extend them, or add a parallel
     relationship. They remain live solely so conversion and parity checks can
     read their evidence:
    Historical conversion inputs:
   - `bank_deposits` as the real-money spine (one curated row per bank credit);
   - `bank_deposit_components` for direct (non-Stripe) composition — checks,
     ACH, wires, other direct payments — each resolving to a `payment_units` row;
   - `stripe_payouts.bank_deposit_id` for the Stripe payout → bank deposit tie
     (a recomputed deterministic pairing with `ambiguous_bank_match`; NOT a
     confirmation workflow — `settlement_links` is retired and dropped);
   - `payment_units` as the canonical donor-level payment/evidence identity;
   - the direct pointer `payment_units.gift_id` plus the unit's tie-fact
     columns for the component/payment-unit → CRM gift relationship (see
     [`docs/adr-unit-gift-pointer.md`](docs/adr-unit-gift-pointer.md); the
     counted `payment_applications` ledger was physically retired by migration
     0195 — never query, write, or revive it): each unit has 0 or 1 counted gift; apparent
     multiple gifts are merged into allocation rows on one gift; the three
     legacy source-anchor columns (`payment_id` / `stripe_charge_id` /
     `donorbox_donation_id`) are dropped; never re-add one;
   - exclusion is a component/payment-unit fact. The current PR #42
     `bank_deposit_exclusions` implementation is being migrated down from
     deposit grain; a deposit's not-fundraising state is derived when all
     components are excluded. Never add a deposit→gift link;
   - `qbo_accounting_checks` as the accounting discrepancy/review sidecar;
   - `source_links` for evidence ↔ evidence (implemented; the old
     source-specific pointer columns are dropped — never add a sibling
     pointer column); gift/allocation↔QBO is derived transitively through the
     component, so never add a direct gift↔QBO link or general M:N QBO table.
7. **Refunds are transaction facts.** A processed refund removes or reduces live
   payment evidence. It does not, by itself, archive the CRM gift, rewrite donor
   intent, or prove the gift was never paid. There is no anticipatory refund
   state — records stay as they are until a refund is actually processed. Follow
   [`docs/workbench-business-rules.md`](docs/workbench-business-rules.md).
8. **Archive by default.** Soft-delete (`archived_at`) is the app-wide default;
   hard deletion is allowed only in an explicitly documented, tested exception.
9. **Production is human-gated.** Agents work on branches, `main` and dev only
   and cannot write to production. Code ships when the owner publishes. Schema
   files (`-- migrate: schema`) apply at API startup; data files
   (`-- migrate: data`) are run by an admin from the Data conversions screen.
   See [`docs/ways-of-working.md`](docs/ways-of-working.md).
10. **Reduction is the architectural success criterion.** Prefer removing an
    authority, write path, fallback, or recomputation call site over adding a new
    representation beside it.

Stop and ask before implementing when a proposed fix:

- updates more than one copy of equivalent logic;
- adds a pointer, status, proposal field, cache, or fallback for an existing fact;
- reads or writes a deprecated, frozen, historical, or dual-write-only field;
- requires a new recomputation call site for a persisted derivative;
- changes money booking, reconciliation grain, donor identity, or lifecycle
  without an invariant test.

## Reconciliation-specific guard

Before any reconciliation change, read:

- [`docs/reconciliation-status.md`](docs/reconciliation-status.md) — what is
  currently implemented and known to be drifting;
- [`docs/workbench-business-rules.md`](docs/workbench-business-rules.md) —
  ratified product semantics (normative even where current code disagrees);
- [`docs/reconciliation-design.md`](docs/reconciliation-design.md) — target money
  and relationship model (with its physical target partly superseded by the
  landed bank-spine ADR);
- [`docs/adr-source-link-ledger.md`](docs/adr-source-link-ledger.md) —
  implemented evidence-to-evidence ledger; `source_links` is the sole
  authority and the old pointer columns were dropped in migration 0149.
- [`docs/adr-match-groups.md`](docs/adr-match-groups.md) — the owner-approved
   match-group model and phased conversion plan. It supersedes the prior
   matching/status model while old tables remain conversion inputs through
   Step 5.

Required rules:

- The three semantic columns are donor/purpose (CRM), payment transaction, and
  accounting evidence. One physical record may serve more than one role. The
  realized deposit-first workbench surfaces them as Composition, Gifts, and
  Accounting over the Bank spine (Bank | Composition | Gifts | Accounting).
- Link completeness and information completeness are independent signals.
- CRM completeness applies to every CRM card on the row, linked or not. A pledge
  by itself is never complete — completeness requires a CRM gift/payment, whose
  allocation rows are authoritative (pledge allocations are intentions).
- Lost or dormant CRM records never render as CRM cards; cards are only for
  gifts believed won.
- `audit_ready` requires the required QuickBooks documentation to be complete,
  not merely the presence of accounting evidence. The system never writes to
  QuickBooks (pull-only); QB-side documentation is done by a human in QuickBooks.
- Completed-lens membership, counts, displayed status, and available actions must
  derive from the same canonical row state.
- Donorbox is donor/purpose evidence, not transaction evidence.
- Accounting-changing actions require the appropriate finance permission.

Do not extend a known implementation drift described in
`docs/reconciliation-status.md`; repair the canonical boundary first.

## Change workflow

### Routine code change

1. Find the recipe in [`docs/change-recipes.md`](docs/change-recipes.md).
2. Update the canonical contract/schema/deriver first.
3. Reuse the shared write service or transaction boundary.
4. Add or update the narrow invariant test.
5. Run scoped checks while iterating; run the required full checks once before
   finishing.
6. Update canonical documentation and memory in the same change when behavior or
   architecture changed.

### Schema or production-data change

- Additive and nullable/defaulted first.
- Dev loop after editing `lib/db/src/schema/`:

```bash
pnpm --filter @workspace/db run push          # apply to dev DB
cd lib/db && pnpm exec tsc -p tsconfig.json   # refresh composite lib declarations
```

  Stale declarations show up as "property does not exist" on leaf typechecks —
  trust `pnpm run typecheck`, which builds libs first.
- Every schema change also needs a uniquely numbered, idempotent migration file
  in `lib/db/migrations/` with a `-- migrate: schema` or `-- migrate: data`
  header (see [`lib/db/migrations/README.md`](lib/db/migrations/README.md)),
  plus a runbook when ordering or data risk is non-trivial. Dev schema changes
  do not prove production readiness: Drizzle must declare SQL-created objects
  exactly as production has them, or the next publish tries to drop them.
- Do not put `BEGIN`/`COMMIT` in a migration file, and do not hand anyone
  `psql` commands for production; the runner and the Data conversions screen
  apply new files.

## Validation

Use the smallest checks that cover the change. Do not run several DB-backed test
commands concurrently; the dedicated test database intentionally serializes them.

| Change | Iteration checks | Before finishing |
|---|---|---|
| OpenAPI contract | regenerate alone, then `pnpm check:codegen` | affected API/web checks |
| Shared library | `pnpm check:libs` + affected changed-scope tests | `pnpm check:full` |
| API server | `pnpm check:api` + `pnpm check:test-api-changed` | `pnpm check:test-api` + `pnpm check:full` |
| Frontend | `pnpm check:web` + `pnpm check:test-web-changed` | `pnpm check:test-web` + `pnpm check:full` |
| Browser flow | component/integration tests first | one focused e2e flow if UI behavior changed |

Run code generation by itself (it mutates the generated dirs; the `codegen`
check is non-mutating):

```bash
pnpm --filter @workspace/api-spec run codegen
```

## Documentation and memory rules

- `replit.md` contains stable rules only; no benchmark counts, migration-phase
  diaries, or one-off incident notes.
- `docs/` contains canonical business rules, architecture, current status, and
  runbooks. Major design docs declare `status` and `last_verified`; see
  [`docs/README.md`](docs/README.md).
- `.agents/memory/` contains durable implementation lessons and routing indexes,
  not competing architecture. Follow `.agents/memory/README.md`.
- When a design changes, update or supersede the old document in the same change.
  Do not leave contradictory "current" statements in multiple files.
- Historical material belongs under an explicit `legacy/` or `archive/` path and
  must not be linked as current guidance.

## Project map

- `lib/db/` — Drizzle schema, DB connection, migrations; `lib/db/SCHEMA.md` is
  the per-table map
- `lib/api-spec/` — canonical API contract (`openapi.yaml`)
- `lib/api-client-react/` — generated React Query client
- `lib/api-zod/` — generated schemas plus shared invariant helpers
- `artifacts/api-server/` — Express API and domain services (port 8080)
- `artifacts/wildflower-crm/` — React frontend (Vite)
- `artifacts/mockup-sandbox/` — design preview server (not deployed)
- `docs/README.md` — documentation authority and subsystem map
- `.agents/memory/MEMORY.md` — selective implementation-memory index

## User working preferences

- Explain material tradeoffs and architectural consequences before a large or
  destructive change.
- Prefer a complete root-cause fix over a convincing local patch.
- In pickers, show blocked rows disabled with the blocking reason; do not hide
  them. Enforcement remains on the write endpoint with specific errors.
- Code changes come as GitHub pull requests, merged only on the owner's
  explicit go; the Replit Agent is not used for coding unless asked.
- Keep documentation and memory current — archive approaches as they go stale —
  but do not create a new memory file for every task.
