-- “People worth knowing” email-intelligence foundation.
-- Run with psql in normal autocommit mode: ALTER TYPE ADD VALUE cannot be
-- safely bundled into a psql -1 transaction with statements that use it.

ALTER TYPE email_proposal_kind ADD VALUE IF NOT EXISTS 'contact_candidate';
ALTER TYPE email_intel_signal_type ADD VALUE IF NOT EXISTS 'contact_candidate';

CREATE TABLE IF NOT EXISTS email_contact_candidate_suppressions (
  sender_email text PRIMARY KEY,
  created_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  reason text,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS email_contact_candidate_daily_usage (
  usage_date date PRIMARY KEY,
  scoring_calls integer NOT NULL DEFAULT 0 CHECK (scoring_calls >= 0),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

-- Candidate dedupe is team-wide rather than mailbox-scoped.  The ordinary
-- proposal index remains in place for all existing proposal kinds.
CREATE UNIQUE INDEX IF NOT EXISTS email_proposals_contact_candidate_sender_pending_uq
  ON email_proposals (lower(subject_email))
  WHERE kind = 'contact_candidate' AND status = 'pending';
