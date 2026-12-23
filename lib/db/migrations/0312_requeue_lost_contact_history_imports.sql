-- migrate: data
-- Queues history imports for every email address linked to a person since
-- Dec 22, 2026 (UTC). Imports queued that day only lived in memory and many
-- failed or were lost. Importing an address again is harmless, and addresses
-- already on the work list are left alone. Needs 0311.
WITH queued AS (
  INSERT INTO contact_history_imports (email_address, mailbox_user_id, source)
  SELECT DISTINCT lower(btrim(e.email)), g.user_id, s.source
  FROM emails e
  JOIN people p ON p.id = e.person_id AND p.archived_at IS NULL
  CROSS JOIN google_oauth_tokens g
  CROSS JOIN (VALUES ('gmail'), ('calendar')) AS s(source)
  WHERE e.created_at >= TIMESTAMP '2026-12-22 00:00:00'
    AND g.revoked_at IS NULL
  ON CONFLICT DO NOTHING
  RETURNING email_address
)
SELECT count(DISTINCT email_address) AS addresses_queued, count(*) AS imports_queued
FROM queued;
