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
