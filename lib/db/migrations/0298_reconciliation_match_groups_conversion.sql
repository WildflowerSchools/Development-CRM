-- Reconciliation match-group conversion from pre-Step-1 evidence links.
--
-- A match group is a connected component of the legacy evidence graph, not a
-- winner-takes-one claim. This keeps a gift that was paid through several
-- payment units together with every bank deposit, and brings gifts funded by a
-- payout's charges into that payout's group.
--
-- Apply after 0297 and Publish. The script is idempotent and does not mutate
-- legacy evidence. 0299 archives untouched earlier conversion output, then
-- invokes this script to rebuild it with the same graph rule.
-- 0301 follows this conversion in every fresh migration sequence: it explains
-- excluded mixed-deposit portions and records whole-deposit contradictions.

CREATE TEMP TABLE IF NOT EXISTS reconciliation_match_conversion_blocked_sources (
  source_type text NOT NULL,
  source_id text NOT NULL,
  PRIMARY KEY (source_type, source_id)
) ON COMMIT DROP;

CREATE TEMP TABLE reconciliation_match_conversion_edges (
  link_type text NOT NULL,
  left_type text NOT NULL,
  left_id text NOT NULL,
  right_type text NOT NULL,
  right_id text NOT NULL
) ON COMMIT DROP;

CREATE TEMP TABLE reconciliation_match_conversion_nodes (
  source_type text NOT NULL,
  source_id text NOT NULL,
  PRIMARY KEY (source_type, source_id)
) ON COMMIT DROP;

CREATE TEMP TABLE reconciliation_match_conversion_exclusions (
  source_type text NOT NULL,
  source_id text NOT NULL,
  reason text NOT NULL,
  source_reference text NOT NULL,
  PRIMARY KEY (source_type, source_id, source_reference)
) ON COMMIT DROP;

-- Stripe payout → bank → charge, with the payment-unit charge→gift edge below.
INSERT INTO reconciliation_match_conversion_edges
SELECT 'payout_bank', 'stripe_payout', p.id, 'bank_transaction', bd.source_bank_transaction_id
FROM stripe_payouts p
JOIN bank_deposits bd ON bd.id = p.bank_deposit_id
WHERE bd.source_bank_transaction_id IS NOT NULL
UNION ALL
SELECT 'payout_charge', 'stripe_payout', p.id, 'stripe_charge', c.id
FROM stripe_payouts p
JOIN stripe_staged_charges c ON c.stripe_payout_id = p.id
WHERE p.bank_deposit_id IS NOT NULL;

-- A direct component can carry bank, QBO, and gift facts. Connect every pair
-- that exists so incomplete provenance still preserves the component graph.
INSERT INTO reconciliation_match_conversion_edges
SELECT 'component_qbo', 'bank_transaction', bd.source_bank_transaction_id,
       'qbo_record', COALESCE(c.source_staged_payment_id, pu.source_staged_payment_id)
FROM bank_deposit_components c
JOIN bank_deposits bd ON bd.id = c.bank_deposit_id
JOIN payment_units pu ON pu.id = c.payment_unit_id
WHERE bd.source_bank_transaction_id IS NOT NULL
  AND COALESCE(c.source_staged_payment_id, pu.source_staged_payment_id) IS NOT NULL
UNION ALL
SELECT 'component_gift', 'bank_transaction', bd.source_bank_transaction_id, 'gift', pu.gift_id
FROM bank_deposit_components c
JOIN bank_deposits bd ON bd.id = c.bank_deposit_id
JOIN payment_units pu ON pu.id = c.payment_unit_id
WHERE bd.source_bank_transaction_id IS NOT NULL AND pu.gift_id IS NOT NULL
UNION ALL
SELECT 'component_qbo_gift', 'qbo_record', COALESCE(c.source_staged_payment_id, pu.source_staged_payment_id),
       'gift', pu.gift_id
FROM bank_deposit_components c
JOIN payment_units pu ON pu.id = c.payment_unit_id
WHERE COALESCE(c.source_staged_payment_id, pu.source_staged_payment_id) IS NOT NULL
  AND pu.gift_id IS NOT NULL;

-- Unit → gift ties connect the source evidence that funded a CRM gift. This is
-- what joins several deposits paid against one gift and a Stripe charge to its
-- payout group.
INSERT INTO reconciliation_match_conversion_edges
SELECT 'unit_gift_qbo', 'gift', pu.gift_id, 'qbo_record', pu.source_staged_payment_id
FROM payment_units pu
WHERE pu.gift_id IS NOT NULL AND pu.source_staged_payment_id IS NOT NULL
UNION ALL
SELECT 'unit_gift_charge', 'gift', pu.gift_id, 'stripe_charge', pu.stripe_charge_id
FROM payment_units pu
WHERE pu.gift_id IS NOT NULL AND pu.stripe_charge_id IS NOT NULL
UNION ALL
SELECT 'unit_qbo_charge', 'qbo_record', pu.source_staged_payment_id, 'stripe_charge', pu.stripe_charge_id
FROM payment_units pu
WHERE pu.source_staged_payment_id IS NOT NULL AND pu.stripe_charge_id IS NOT NULL;

-- Cross-source ledger claims remain edges between their actual evidence rows.
INSERT INTO reconciliation_match_conversion_edges
SELECT 'charge_qb_tie', 'stripe_charge', sl.stripe_charge_id, 'qbo_record', sl.qb_staged_payment_id
FROM source_links sl WHERE sl.link_type = 'charge_qb_tie'
UNION ALL
SELECT 'charge_fee_row', 'stripe_charge', sl.stripe_charge_id, 'qbo_record', sl.qb_staged_payment_id
FROM source_links sl WHERE sl.link_type = 'charge_fee_row'
UNION ALL
SELECT 'qbo_line_deposit', 'bank_transaction', bd.source_bank_transaction_id, 'qbo_record', sl.qb_staged_payment_id
FROM source_links sl
JOIN bank_deposits bd ON bd.id = sl.bank_deposit_id
WHERE sl.link_type = 'qbo_line_deposit' AND bd.source_bank_transaction_id IS NOT NULL
UNION ALL
SELECT 'payout_qb_settlement', 'stripe_payout', sl.stripe_payout_id, 'qbo_record', sl.qb_staged_payment_id
FROM source_links sl WHERE sl.link_type = 'payout_qb_settlement'
UNION ALL
SELECT 'donorbox_qb_gift', 'gift', pu.gift_id, 'qbo_record', sl.qb_staged_payment_id
FROM source_links sl
JOIN payment_units pu ON pu.donorbox_donation_id = sl.donorbox_donation_id
WHERE sl.link_type = 'donorbox_qb' AND pu.gift_id IS NOT NULL;

-- Standalone source facts still receive a component/group. Donorbox itself is
-- evidence only, not a match-group member type, so its QBO row is the node.
INSERT INTO reconciliation_match_conversion_nodes (source_type, source_id)
SELECT left_type, left_id FROM reconciliation_match_conversion_edges
UNION
SELECT right_type, right_id FROM reconciliation_match_conversion_edges
UNION
SELECT 'qbo_record', sl.qb_staged_payment_id
FROM source_links sl
WHERE sl.link_type = 'donorbox_qb' AND sl.qb_staged_payment_id IS NOT NULL
UNION
SELECT 'gift', pu.gift_id FROM payment_units pu WHERE pu.gift_id IS NOT NULL
UNION
SELECT 'stripe_payout', p.id FROM stripe_payouts p WHERE p.bank_deposit_id IS NOT NULL;

-- A legacy exclusion is an annotation, not a competing money edge. It applies
-- to a component only if that component has no CRM gift. Otherwise it is a
-- genuine contradiction and is retained in the report instead of splitting
-- the connected component.
INSERT INTO reconciliation_match_conversion_exclusions
SELECT 'bank_transaction', bd.source_bank_transaction_id, e.reason::text, 'bank_deposit_exclusion:' || e.id
FROM bank_deposit_exclusions e
JOIN bank_deposits bd ON bd.id = e.bank_deposit_id
WHERE bd.source_bank_transaction_id IS NOT NULL
UNION ALL
SELECT 'bank_transaction', bd.source_bank_transaction_id, c.exclusion_reason::text, 'bank_deposit_component:' || c.id
FROM bank_deposit_components c
JOIN bank_deposits bd ON bd.id = c.bank_deposit_id
WHERE bd.source_bank_transaction_id IS NOT NULL AND c.exclusion_reason IS NOT NULL;

INSERT INTO reconciliation_match_conversion_nodes (source_type, source_id)
SELECT source_type, source_id
FROM reconciliation_match_conversion_exclusions
ON CONFLICT DO NOTHING;

CREATE TEMP TABLE reconciliation_match_conversion_arcs ON COMMIT DROP AS
SELECT left_type AS from_type, left_id AS from_id, right_type AS to_type, right_id AS to_id
FROM reconciliation_match_conversion_edges
UNION
SELECT right_type AS from_type, right_id AS from_id, left_type AS to_type, left_id AS to_id
FROM reconciliation_match_conversion_edges;

CREATE TEMP TABLE reconciliation_match_conversion_component_nodes ON COMMIT DROP AS
WITH RECURSIVE walk(root_type, root_id, source_type, source_id) AS (
  SELECT source_type, source_id, source_type, source_id
  FROM reconciliation_match_conversion_nodes
  UNION
  SELECT walk.root_type, walk.root_id, arc.to_type, arc.to_id
  FROM walk
  JOIN reconciliation_match_conversion_arcs arc
    ON arc.from_type = walk.source_type AND arc.from_id = walk.source_id
)
SELECT source_type, source_id, min(root_type || ':' || root_id) AS component_key
FROM walk
GROUP BY source_type, source_id;

CREATE TEMP TABLE reconciliation_match_conversion_components ON COMMIT DROP AS
SELECT
  component_key,
  'rmg_cc_' || substr(md5(component_key), 1, 24) AS group_id,
  EXISTS (
    SELECT 1 FROM reconciliation_match_conversion_component_nodes member
    WHERE member.component_key = node.component_key AND member.source_type = 'gift'
  ) AS has_gift,
  (
    SELECT min(exclusion.reason)
    FROM reconciliation_match_conversion_exclusions exclusion
    JOIN reconciliation_match_conversion_component_nodes excluded_node
      ON excluded_node.source_type = exclusion.source_type
     AND excluded_node.source_id = exclusion.source_id
    WHERE excluded_node.component_key = node.component_key
  ) AS exclusion_reason,
  (
    SELECT string_agg(DISTINCT edge.link_type, ', ' ORDER BY edge.link_type)
    FROM reconciliation_match_conversion_edges edge
    JOIN reconciliation_match_conversion_component_nodes edge_node
      ON edge_node.source_type = edge.left_type
     AND edge_node.source_id = edge.left_id
    WHERE edge_node.component_key = node.component_key
  ) AS link_types
FROM reconciliation_match_conversion_component_nodes node
GROUP BY node.component_key;

CREATE TEMP TABLE reconciliation_match_conversion_conflicts (
  category text NOT NULL,
  source_type text NOT NULL,
  source_id text NOT NULL,
  kept_group_id text,
  kept_side text NOT NULL,
  dropped_side jsonb NOT NULL
) ON COMMIT DROP;

INSERT INTO reconciliation_match_conversion_conflicts
SELECT
  'exclusion_vs_fundraising_gift',
  exclusion.source_type,
  exclusion.source_id,
  component.group_id,
  'fundraising_component',
  jsonb_build_array(jsonb_build_object(
    'source_reference', exclusion.source_reference,
    'reason', exclusion.reason
  ))
FROM reconciliation_match_conversion_exclusions exclusion
JOIN reconciliation_match_conversion_component_nodes node
  ON node.source_type = exclusion.source_type AND node.source_id = exclusion.source_id
JOIN reconciliation_match_conversion_components component
  ON component.component_key = node.component_key
WHERE component.has_gift;

INSERT INTO reconciliation_groups (id, note, not_fundraising_reason, archived_at)
SELECT
  component.group_id,
  'Converted connected component from legacy links: ' || COALESCE(component.link_types, 'isolated evidence'),
  CASE WHEN component.has_gift THEN NULL ELSE component.exclusion_reason END,
  NULL
FROM reconciliation_match_conversion_components component
WHERE NOT EXISTS (
  SELECT 1
  FROM reconciliation_match_conversion_blocked_sources blocked
  JOIN reconciliation_match_conversion_component_nodes node
    ON node.source_type = blocked.source_type AND node.source_id = blocked.source_id
  WHERE node.component_key = component.component_key
)
ON CONFLICT (id) DO UPDATE SET
  note = EXCLUDED.note,
  not_fundraising_reason = EXCLUDED.not_fundraising_reason,
  archived_at = NULL;

INSERT INTO reconciliation_group_members (id, group_id, source_type, source_id, archived_at)
SELECT
  'rmgm_' || node.source_type || '_' || node.source_id,
  component.group_id,
  node.source_type::reconciliation_group_member_source_type,
  node.source_id,
  NULL
FROM reconciliation_match_conversion_component_nodes node
JOIN reconciliation_match_conversion_components component
  ON component.component_key = node.component_key
WHERE NOT EXISTS (
  SELECT 1
  FROM reconciliation_match_conversion_blocked_sources blocked
  JOIN reconciliation_match_conversion_component_nodes component_node
    ON component_node.source_type = blocked.source_type AND component_node.source_id = blocked.source_id
  WHERE component_node.component_key = node.component_key
)
ON CONFLICT (id) DO UPDATE SET
  group_id = EXCLUDED.group_id,
  archived_at = NULL
WHERE reconciliation_group_members.archived_at IS NOT NULL;

-- Machine-readable reports emitted by psql and retained only for this run.
SELECT
  'conversion_counts' AS report,
  edge.link_type,
  count(*) AS edges
FROM reconciliation_match_conversion_edges edge
GROUP BY edge.link_type
ORDER BY edge.link_type;

SELECT
  'conversion_conflicts' AS report,
  category,
  source_type,
  source_id,
  kept_group_id,
  kept_side,
  dropped_side
FROM reconciliation_match_conversion_conflicts
ORDER BY category, source_type, source_id;

SELECT
  'large_components' AS report,
  component.group_id,
  jsonb_object_agg(member.source_type, member.member_count ORDER BY member.source_type) AS member_counts
FROM reconciliation_match_conversion_components component
JOIN (
  SELECT component_key, source_type, count(*) AS member_count
  FROM reconciliation_match_conversion_component_nodes
  GROUP BY component_key, source_type
) member ON member.component_key = component.component_key
GROUP BY component.group_id
HAVING sum(member.member_count) > 50
ORDER BY component.group_id;
