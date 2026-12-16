-- migrate: schema
-- Restores the unique index from 0294 that production is missing: one pending
-- contact-candidate proposal per sender address, team-wide.
-- If duplicate pending rows already exist, the index is skipped with a NOTICE
-- (so the API still starts) and the duplicates are counted for review; rerun
-- this logic after clearing them, in a new file.
DO $$
DECLARE
  dupes integer;
BEGIN
  IF to_regclass('public.email_proposals_contact_candidate_sender_pending_uq') IS NOT NULL THEN
    RETURN;
  END IF;
  SELECT count(*) INTO dupes FROM (
    SELECT lower(subject_email)
    FROM email_proposals
    WHERE kind = 'contact_candidate' AND status = 'pending'
    GROUP BY lower(subject_email)
    HAVING count(*) > 1
  ) d;
  IF dupes > 0 THEN
    RAISE NOTICE 'Skipped email_proposals_contact_candidate_sender_pending_uq: % sender(s) have duplicate pending contact candidates', dupes;
    RETURN;
  END IF;
  CREATE UNIQUE INDEX email_proposals_contact_candidate_sender_pending_uq
    ON email_proposals (lower(subject_email))
    WHERE kind = 'contact_candidate' AND status = 'pending';
END $$;
