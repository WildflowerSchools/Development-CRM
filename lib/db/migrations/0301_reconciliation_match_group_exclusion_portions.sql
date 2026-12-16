-- Explain excluded portions of otherwise fundraising deposits after the 0298
-- connected-component conversion. Apply after 0300. This migration does not
-- touch legacy evidence and leaves any conversion group with human changes alone.

CREATE TABLE IF NOT EXISTS reconciliation_group_conversion_reviews (
  id text PRIMARY KEY,
  group_id text NOT NULL REFERENCES reconciliation_groups(id) ON DELETE RESTRICT,
  kind text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT reconciliation_group_conversion_reviews_group_kind_uq UNIQUE (group_id, kind)
);

CREATE INDEX IF NOT EXISTS reconciliation_group_conversion_reviews_group_idx
  ON reconciliation_group_conversion_reviews (group_id);

CREATE TEMP TABLE reconciliation_match_exclusion_portion_targets ON COMMIT DROP AS
SELECT g.id
FROM reconciliation_groups g
WHERE g.id LIKE 'rmg\_%' ESCAPE '\'
  AND g.archived_at IS NULL
  AND g.created_by_user_id IS NULL
  AND g.updated_by_user_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM reconciliation_group_members m
    WHERE m.group_id = g.id
      AND m.archived_at IS NULL
      AND m.created_by_user_id IS NOT NULL
  )
  AND NOT EXISTS (
    SELECT 1 FROM reconciliation_group_adjustments a
    WHERE a.group_id = g.id
      AND a.archived_at IS NULL
      AND a.source <> 'conversion'
  )
  AND NOT EXISTS (
    SELECT 1 FROM qbo_todo_items t WHERE t.group_id = g.id
  );

-- A component exclusion in a mixed deposit is not a competing relationship.
-- Its positive amount explains extra bank money beyond the fundraising gifts.
INSERT INTO reconciliation_group_adjustments (
  id, group_id, gift_id, kind, amount, source, note
)
SELECT
  'rmgadj_component_exclusion_' || component.id,
  target.id,
  NULL,
  'not_fundraising_portion'::reconciliation_group_adjustment_kind,
  component.amount,
  'conversion'::reconciliation_group_adjustment_source,
  concat_ws(': ', component.exclusion_reason::text, NULLIF(btrim(component.exclusion_note), ''))
FROM reconciliation_match_exclusion_portion_targets target
JOIN reconciliation_group_members member
  ON member.group_id = target.id
 AND member.source_type = 'bank_transaction'
 AND member.archived_at IS NULL
JOIN bank_deposits deposit
  ON deposit.source_bank_transaction_id = member.source_id
JOIN bank_deposit_components component
  ON component.bank_deposit_id = deposit.id
WHERE component.exclusion_reason IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM reconciliation_group_members gift_member
    WHERE gift_member.group_id = target.id
      AND gift_member.source_type = 'gift'
      AND gift_member.archived_at IS NULL
  )
ON CONFLICT (id) DO NOTHING;

-- A whole-deposit exclusion alongside gifts remains contradictory: it cannot
-- be represented as a partial adjustment, so preserve it for human review.
INSERT INTO reconciliation_group_conversion_reviews (id, group_id, kind, details)
SELECT
  'rmgr_deposit_exclusion_' || exclusion.id,
  target.id,
  'needs_review_exclusion_with_gift',
  jsonb_build_object(
    'bank_deposit_exclusion_id', exclusion.id,
    'reason', exclusion.reason::text
  )
FROM reconciliation_match_exclusion_portion_targets target
JOIN reconciliation_group_members member
  ON member.group_id = target.id
 AND member.source_type = 'bank_transaction'
 AND member.archived_at IS NULL
JOIN bank_deposits deposit
  ON deposit.source_bank_transaction_id = member.source_id
JOIN bank_deposit_exclusions exclusion
  ON exclusion.bank_deposit_id = deposit.id
WHERE EXISTS (
  SELECT 1 FROM reconciliation_group_members gift_member
  WHERE gift_member.group_id = target.id
    AND gift_member.source_type = 'gift'
    AND gift_member.archived_at IS NULL
)
ON CONFLICT (group_id, kind) DO NOTHING;

SELECT
  'conversion_adjustments_by_reason' AS report,
  split_part(note, ':', 1) AS exclusion_reason,
  count(*) AS adjustments_added
FROM reconciliation_group_adjustments
WHERE source = 'conversion'
  AND kind = 'not_fundraising_portion'
  AND archived_at IS NULL
GROUP BY split_part(note, ':', 1)
ORDER BY exclusion_reason;

SELECT
  'needs_review_exclusion_with_gift' AS report,
  review.group_id,
  review.details
FROM reconciliation_group_conversion_reviews review
WHERE review.kind = 'needs_review_exclusion_with_gift'
ORDER BY review.group_id;

SELECT
  'preserved_conversion_groups' AS report,
  g.id,
  CASE
    WHEN g.created_by_user_id IS NOT NULL OR g.updated_by_user_id IS NOT NULL THEN 'group_metadata_changed'
    WHEN EXISTS (
      SELECT 1 FROM reconciliation_group_members m
      WHERE m.group_id = g.id AND m.archived_at IS NULL AND m.created_by_user_id IS NOT NULL
    ) THEN 'human_member_added'
    WHEN EXISTS (
      SELECT 1 FROM reconciliation_group_adjustments a
      WHERE a.group_id = g.id AND a.archived_at IS NULL AND a.source <> 'conversion'
    ) THEN 'human_adjustment_added'
    WHEN EXISTS (SELECT 1 FROM qbo_todo_items t WHERE t.group_id = g.id) THEN 'qbo_todo_added'
  END AS reason
FROM reconciliation_groups g
WHERE g.id LIKE 'rmg\_%' ESCAPE '\'
  AND g.archived_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM reconciliation_match_exclusion_portion_targets target
    WHERE target.id = g.id
  )
ORDER BY g.id;
