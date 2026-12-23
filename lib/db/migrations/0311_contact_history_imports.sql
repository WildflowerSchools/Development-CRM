-- migrate: schema
-- Work list for the Gmail and Calendar history imports that run after an email
-- address is linked to a person. Additive; no existing data changes.
CREATE TABLE IF NOT EXISTS contact_history_imports (
  email_address text NOT NULL,
  mailbox_user_id text NOT NULL,
  source text NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  last_error text,
  CONSTRAINT contact_history_imports_pkey
    PRIMARY KEY (email_address, mailbox_user_id, source),
  CONSTRAINT contact_history_imports_mailbox_user_id_fkey
    FOREIGN KEY (mailbox_user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT contact_history_imports_source_check
    CHECK (source IN ('gmail', 'calendar'))
);
