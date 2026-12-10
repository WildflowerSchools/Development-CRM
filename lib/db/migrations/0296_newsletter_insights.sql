-- “Newsletter insights” email-intelligence foundation.
-- Run with psql in normal autocommit mode: ALTER TYPE ADD VALUE cannot be
-- safely bundled into a psql -1 transaction with statements that use it.

ALTER TYPE email_proposal_kind ADD VALUE IF NOT EXISTS 'newsletter_insight';

-- Cross-mailbox message identity ledger. The pipeline uses the Gmail
-- Message-ID header, then a normalized sender + subject + date fallback.
CREATE TABLE IF NOT EXISTS newsletter_insight_dedupe (
  message_identity text PRIMARY KEY,
  processed_at timestamp with time zone NOT NULL DEFAULT now()
);

-- Durable, cross-instance daily caps for the independent triage and
-- extraction passes.
CREATE TABLE IF NOT EXISTS newsletter_insight_daily_usage (
  usage_date text PRIMARY KEY,
  triage_calls integer NOT NULL DEFAULT 0 CHECK (triage_calls >= 0),
  extraction_calls integer NOT NULL DEFAULT 0 CHECK (extraction_calls >= 0),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CHECK (triage_calls >= 0 AND extraction_calls >= 0)
);
