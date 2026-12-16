-- migrate: schema
-- SCHEMA CHANGE ONLY. Additive, nullable, idempotent.
-- Gmail sync sets gmail_removed_at when Gmail deletes a stored DRAFT message
-- (a superseded autosave version, a discarded draft, or the draft copy of a
-- message that was then sent under a new id). Rows are never deleted; a
-- removed draft is hidden from email lists and can be restored by clearing
-- this column.
ALTER TABLE email_messages ADD COLUMN IF NOT EXISTS gmail_removed_at timestamptz;
-- Unmatched messages are kept only as header rows in email_sync_skip. Those
-- rows feed "people you've emailed" and contact-candidate checks, so they
-- carry the same unsent-draft flag as email_messages.
ALTER TABLE email_sync_skip ADD COLUMN IF NOT EXISTS is_draft boolean NOT NULL DEFAULT false;
