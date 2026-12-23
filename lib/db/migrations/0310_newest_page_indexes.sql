-- migrate: schema
-- Indexes that let the Feed, Meetings and Trips read one page of email or
-- calendar events instead of the whole table. Additive; no data changes.
CREATE INDEX IF NOT EXISTS email_messages_sent_at_id_idx
  ON email_messages (sent_at DESC, id);
CREATE INDEX IF NOT EXISTS email_messages_gmail_message_id_idx
  ON email_messages (gmail_message_id);
CREATE INDEX IF NOT EXISTS calendar_events_start_at_id_idx
  ON calendar_events (start_at, id);
CREATE INDEX IF NOT EXISTS calendar_events_gcal_event_id_trimmed_idx
  ON calendar_events (btrim(gcal_event_id));
CREATE INDEX IF NOT EXISTS emails_email_trimmed_lower_idx
  ON emails (lower(btrim(email)));
