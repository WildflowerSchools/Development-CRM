-- Reconciliation match-group conversion from pre-Step-1 evidence links.
-- Apply after 0297 and Publish. This file is idempotent: deterministic ids and
-- the active-member uniqueness constraint preserve the first, most-specific
-- legacy relationship selected below. It never changes legacy evidence tables.

CREATE TEMP TABLE reconciliation_match_conversion_candidates (
  link_type text NOT NULL,
  priority integer NOT NULL,
  group_id text NOT NULL,
  group_note text NOT NULL,
  not_fundraising_reason text,
  source_type text NOT NULL,
  source_id text NOT NULL
) ON COMMIT DROP;

-- Most-specific evidence relationships win over a broad payout/deposit
-- relationship. A fee-row is deliberately less specific than a charge↔QBO tie.
INSERT INTO reconciliation_match_conversion_candidates
SELECT 'charge_qb_tie', 10, 'rmg_charge_qb_' || sl.id, 'Converted from charge ↔ QuickBooks tie', NULL,
       'stripe_charge', sl.stripe_charge_id
FROM source_links sl WHERE sl.link_type = 'charge_qb_tie'
UNION ALL
SELECT 'charge_qb_tie', 10, 'rmg_charge_qb_' || sl.id, 'Converted from charge ↔ QuickBooks tie', NULL,
       'qbo_record', sl.qb_staged_payment_id
FROM source_links sl WHERE sl.link_type = 'charge_qb_tie'
UNION ALL
SELECT 'charge_fee_row', 20, 'rmg_charge_fee_' || sl.id, 'Converted from charge fee-row claim', NULL,
       'stripe_charge', sl.stripe_charge_id
FROM source_links sl WHERE sl.link_type = 'charge_fee_row'
UNION ALL
SELECT 'charge_fee_row', 20, 'rmg_charge_fee_' || sl.id, 'Converted from charge fee-row claim', NULL,
       'qbo_record', sl.qb_staged_payment_id
FROM source_links sl WHERE sl.link_type = 'charge_fee_row'
UNION ALL
SELECT 'donorbox_qb', 10, 'rmg_donorbox_qb_' || sl.id, 'Converted from Donorbox ↔ QuickBooks link', NULL,
       'qbo_record', sl.qb_staged_payment_id
FROM source_links sl WHERE sl.link_type = 'donorbox_qb'
UNION ALL
SELECT 'qbo_line_deposit', 15, 'rmg_deposit_qbo_' || sl.id, 'Converted from deposit ↔ QuickBooks line', NULL,
       'qbo_record', sl.qb_staged_payment_id
FROM source_links sl WHERE sl.link_type = 'qbo_line_deposit'
UNION ALL
SELECT 'qbo_line_deposit', 15, 'rmg_deposit_qbo_' || sl.id, 'Converted from deposit ↔ QuickBooks line', NULL,
       'bank_transaction', bd.source_bank_transaction_id
FROM source_links sl JOIN bank_deposits bd ON bd.id = sl.bank_deposit_id
WHERE sl.link_type = 'qbo_line_deposit' AND bd.source_bank_transaction_id IS NOT NULL
UNION ALL
SELECT 'payout_qb_settlement', 15, 'rmg_payout_qbo_' || sl.id, 'Converted from payout ↔ QuickBooks settlement', NULL,
       'stripe_payout', sl.stripe_payout_id
FROM source_links sl WHERE sl.link_type = 'payout_qb_settlement'
UNION ALL
SELECT 'payout_qb_settlement', 15, 'rmg_payout_qbo_' || sl.id, 'Converted from payout ↔ QuickBooks settlement', NULL,
       'qbo_record', sl.qb_staged_payment_id
FROM source_links sl WHERE sl.link_type = 'payout_qb_settlement'
UNION ALL
SELECT 'component', 30, 'rmg_component_' || c.id, 'Converted from bank deposit component',
       c.exclusion_reason::text, 'bank_transaction', bd.source_bank_transaction_id
FROM bank_deposit_components c JOIN bank_deposits bd ON bd.id = c.bank_deposit_id
WHERE bd.source_bank_transaction_id IS NOT NULL
UNION ALL
SELECT 'component', 30, 'rmg_component_' || c.id, 'Converted from bank deposit component',
       c.exclusion_reason::text, 'qbo_record', COALESCE(c.source_staged_payment_id, pu.source_staged_payment_id)
FROM bank_deposit_components c JOIN payment_units pu ON pu.id = c.payment_unit_id
WHERE COALESCE(c.source_staged_payment_id, pu.source_staged_payment_id) IS NOT NULL
UNION ALL
SELECT 'component', 30, 'rmg_component_' || c.id, 'Converted from bank deposit component',
       c.exclusion_reason::text, 'gift', pu.gift_id
FROM bank_deposit_components c JOIN payment_units pu ON pu.id = c.payment_unit_id
WHERE pu.gift_id IS NOT NULL
UNION ALL
SELECT 'deposit_exclusion', 25, 'rmg_deposit_exclusion_' || e.id, 'Converted from bank deposit exclusion',
       e.reason::text, 'bank_transaction', bd.source_bank_transaction_id
FROM bank_deposit_exclusions e JOIN bank_deposits bd ON bd.id = e.bank_deposit_id
WHERE bd.source_bank_transaction_id IS NOT NULL
UNION ALL
SELECT 'payout_bank', 40, 'rmg_payout_' || p.id, 'Converted from Stripe payout bank pairing', NULL,
       'stripe_payout', p.id
FROM stripe_payouts p WHERE p.bank_deposit_id IS NOT NULL
UNION ALL
SELECT 'payout_bank', 40, 'rmg_payout_' || p.id, 'Converted from Stripe payout bank pairing', NULL,
       'bank_transaction', bd.source_bank_transaction_id
FROM stripe_payouts p JOIN bank_deposits bd ON bd.id = p.bank_deposit_id
WHERE bd.source_bank_transaction_id IS NOT NULL
UNION ALL
SELECT 'payout_bank', 40, 'rmg_payout_' || p.id, 'Converted from Stripe payout bank pairing', NULL,
       'stripe_charge', c.id
FROM stripe_payouts p JOIN stripe_staged_charges c ON c.stripe_payout_id = p.id
WHERE p.bank_deposit_id IS NOT NULL
UNION ALL
SELECT 'unit_gift', 50, 'rmg_unit_' || pu.id, 'Converted from payment-unit gift tie', NULL,
       'gift', pu.gift_id
FROM payment_units pu WHERE pu.gift_id IS NOT NULL
UNION ALL
SELECT 'unit_gift', 50, 'rmg_unit_' || pu.id, 'Converted from payment-unit gift tie', NULL,
       'qbo_record', pu.source_staged_payment_id
FROM payment_units pu WHERE pu.gift_id IS NOT NULL AND pu.source_staged_payment_id IS NOT NULL
UNION ALL
SELECT 'unit_gift', 50, 'rmg_unit_' || pu.id, 'Converted from payment-unit gift tie', NULL,
       'stripe_charge', pu.stripe_charge_id
FROM payment_units pu WHERE pu.gift_id IS NOT NULL AND pu.stripe_charge_id IS NOT NULL;

-- Add source-link/Donorbox gift context to the same candidate group.
INSERT INTO reconciliation_match_conversion_candidates
SELECT 'charge_qb_tie_gift', 10, 'rmg_charge_qb_' || sl.id, 'Converted from charge ↔ QuickBooks tie', NULL,
       'gift', pu.gift_id
FROM source_links sl
JOIN payment_units pu ON pu.stripe_charge_id = sl.stripe_charge_id
WHERE sl.link_type = 'charge_qb_tie' AND pu.gift_id IS NOT NULL
UNION ALL
SELECT 'donorbox_qb_gift', 10, 'rmg_donorbox_qb_' || sl.id, 'Converted from Donorbox ↔ QuickBooks link', NULL,
       'gift', pu.gift_id
FROM source_links sl
JOIN payment_units pu ON pu.donorbox_donation_id = sl.donorbox_donation_id
WHERE sl.link_type = 'donorbox_qb' AND pu.gift_id IS NOT NULL
UNION ALL
SELECT 'qbo_line_deposit_gift', 15, 'rmg_deposit_qbo_' || sl.id, 'Converted from deposit ↔ QuickBooks line', NULL,
       'gift', pu.gift_id
FROM source_links sl
JOIN bank_deposit_components c ON c.bank_deposit_id = sl.bank_deposit_id
JOIN payment_units pu ON pu.id = c.payment_unit_id
WHERE sl.link_type = 'qbo_line_deposit' AND pu.gift_id IS NOT NULL;

CREATE TEMP TABLE reconciliation_match_conversion_ranked ON COMMIT DROP AS
SELECT c.*,
  row_number() OVER (
    PARTITION BY c.source_type, c.source_id
    ORDER BY c.priority, c.group_id, c.link_type
  ) AS source_rank
FROM (
  SELECT DISTINCT link_type, priority, group_id, group_note, not_fundraising_reason, source_type, source_id
  FROM reconciliation_match_conversion_candidates
) c;

CREATE TEMP TABLE reconciliation_match_conversion_conflicts ON COMMIT DROP AS
SELECT source_type, source_id,
  min(group_id) FILTER (WHERE source_rank = 1) AS kept_group_id,
  min(link_type) FILTER (WHERE source_rank = 1) AS kept_link_type,
  array_agg(jsonb_build_object('group_id', group_id, 'link_type', link_type, 'priority', priority)
            ORDER BY priority, group_id, link_type) FILTER (WHERE source_rank > 1) AS dropped_links
FROM reconciliation_match_conversion_ranked
GROUP BY source_type, source_id
HAVING count(*) > 1;

INSERT INTO reconciliation_groups (id, note, not_fundraising_reason)
SELECT DISTINCT group_id, group_note, not_fundraising_reason
FROM reconciliation_match_conversion_ranked
WHERE source_rank = 1
ON CONFLICT (id) DO UPDATE SET
  note = EXCLUDED.note,
  not_fundraising_reason = COALESCE(reconciliation_groups.not_fundraising_reason, EXCLUDED.not_fundraising_reason);

INSERT INTO reconciliation_group_members (id, group_id, source_type, source_id)
SELECT 'rmgm_' || source_type || '_' || source_id, group_id,
       source_type::reconciliation_group_member_source_type, source_id
FROM reconciliation_match_conversion_ranked
WHERE source_rank = 1
ON CONFLICT (source_type, source_id) WHERE archived_at IS NULL DO NOTHING;

-- Machine-readable report emitted by psql and retained for this session only.
SELECT 'conversion_counts' AS report,
       link_type,
       count(*) FILTER (WHERE source_rank = 1) AS kept_members,
       count(*) FILTER (WHERE source_rank > 1) AS dropped_members
FROM reconciliation_match_conversion_ranked
GROUP BY link_type
ORDER BY link_type;

SELECT 'conversion_conflicts' AS report, *
FROM reconciliation_match_conversion_conflicts
ORDER BY source_type, source_id;
