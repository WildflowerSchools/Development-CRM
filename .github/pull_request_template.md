## What changes for users

<!-- Plain words: what someone using the CRM will notice. Link the feedback item or report if there is one. -->

## How it works

<!-- The concept changed, its authority (schema, deriver, service), and anything removed. -->

## Release notes for the owner

- Migration: none / `NNNN_name.sql` (`-- migrate: schema` runs at startup / `-- migrate: data` runs from Data conversions)
- By-hand steps before or after publishing (secrets, Clerk, connector, data conversion): none / ...
- Expected publish SQL: additive only / ...

## Checks run

- [ ] Scoped checks while iterating (`pnpm check:...`)
- [ ] Full checks: `pnpm check:full` and the affected test suites
- [ ] Test failures that already exist on `main` are listed here, not hidden
- [ ] Docs, `docs/product-rules.md` and `claude-skills/` updated if behavior or a connector tool changed
- [ ] No donor names, gift amounts, notes or secrets in code, tests or this description

## Access, data and recovery

For each affected area, include the evidence or explain why it does not apply. Keep real records and credentials out of the PR.

- [ ] Test server-side permissions using fictional records. Verify invitation, deactivation, role boundaries and read-only access to donor records.
- [ ] For each new integration, record its owner, purpose, minimum scopes, data categories, retention, revocation steps and review date in the private inventory.
- [ ] For AI features, verify the approved provider and training settings. Minimize prompt data. Test that results and logs exclude unauthorized records, secrets and sensitive fields. Treat retrieved content as untrusted.
- [ ] For persistent changes, identify the backup, latest successful restore check, rollback procedure and any records requiring manual reconciliation.
- [ ] Record independent review for sensitive changes and any remaining release steps. A passing build alone does not authorize deployment.
