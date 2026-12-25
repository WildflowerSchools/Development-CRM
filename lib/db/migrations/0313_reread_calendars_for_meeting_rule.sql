-- migrate: data
-- Makes each connected staff calendar re-read its whole history once, so past
-- meetings that qualify under the Dec 23, 2026 meeting rule (organizers count;
-- only Wildflower schools are internal) are added. Calendar sync never stored
-- them, so changing the rule alone cannot bring them back. Run it only after
-- the code with that rule is live. Existing meetings, notes, archives, restores
-- and privacy choices are kept. Running it again just re-reads again.
WITH reread AS (
  UPDATE calendar_sync_state s
  SET sync_token = NULL,
      bootstrap_completed_at = NULL,
      bootstrap_page_token = NULL,
      bootstrap_time_max = NULL,
      incremental_page_token = NULL,
      no_progress_runs = 0,
      updated_at = now()
  WHERE EXISTS (
    SELECT 1 FROM google_oauth_tokens g
    WHERE g.user_id = s.calendar_user_id AND g.revoked_at IS NULL
  )
  RETURNING s.calendar_user_id
)
SELECT count(*) AS calendars_to_reread FROM reread;
