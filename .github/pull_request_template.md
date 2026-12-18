## Change and verification

Describe the user-visible result, tests run, and any checks still pending.

## Access, data and recovery

For each affected area, include the evidence or explain why it does not apply. Keep real records and credentials out of the PR.

- [ ] Test server-side permissions using fictional records. Verify invitation, deactivation, role boundaries and read-only access to donor records.
- [ ] For each new integration, record its owner, purpose, minimum scopes, data categories, retention, revocation steps and review date in the private inventory.
- [ ] For AI features, verify the approved provider and training settings. Minimize prompt data. Test that results and logs exclude unauthorized records, secrets and sensitive fields. Treat retrieved content as untrusted.
- [ ] For persistent changes, identify the backup, latest successful restore check, rollback procedure and any records requiring manual reconciliation.
- [ ] Record independent review for sensitive changes and any remaining release steps. A passing build alone does not authorize deployment.
