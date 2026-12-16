-- Reconciliation match-group conversion from the pre-Step-1 link model.
-- Apply ONLY after 0297 and the application Publish. Idempotent by deterministic
-- ids. This keeps the most specific existing relationship; a source already in an
-- active group is never silently moved into a second group.

-- 1. Stripe payout → projected bank credit → charges → their gifts.
INSERT INTO reconciliation_groups (id, note)
SELECT 'rmg_payout_' || p.id, 'Converted from Stripe payout bank-deposit pairing'
FROM stripe_payouts p
WHERE p.bank_deposit_id IS NOT NULL
ON CONFLICT (id) DO NOTHING;

INSERT INTO reconciliation_group_members (id, group_id, source_type, source_id)
SELECT 'rmgm_payout_' || p.id, 'rmg_payout_' || p.id, 'stripe_payout', p.id
FROM stripe_payouts p
WHERE p.bank_deposit_id IS NOT NULL
ON CONFLICT (id) DO NOTHING;

INSERT INTO reconciliation_group_members (id, group_id, source_type, source_id)
SELECT 'rmgm_payout_bank_' || p.id, 'rmg_payout_' || p.id, 'bank_transaction', d.source_bank_transaction_id
FROM stripe_payouts p
JOIN bank_deposits d ON d.id = p.bank_deposit_id
WHERE d.source_bank_transaction_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM reconciliation_group_members m
    WHERE m.source_type = 'bank_transaction' AND m.source_id = d.source_bank_transaction_id
      AND m.archived_at IS NULL
  )
ON CONFLICT (source_type, source_id) WHERE archived_at IS NULL DO NOTHING;

INSERT INTO reconciliation_group_members (id, group_id, source_type, source_id)
SELECT 'rmgm_payout_charge_' || p.id || '_' || c.id, 'rmg_payout_' || p.id,
       'stripe_charge', c.id
FROM stripe_payouts p
JOIN stripe_staged_charges c ON c.stripe_payout_id = p.id
WHERE p.bank_deposit_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM reconciliation_group_members m
    WHERE m.source_type = 'stripe_charge' AND m.source_id = c.id AND m.archived_at IS NULL
  )
ON CONFLICT (source_type, source_id) WHERE archived_at IS NULL DO NOTHING;

INSERT INTO reconciliation_group_members (id, group_id, source_type, source_id)
SELECT 'rmgm_payout_gift_' || p.id || '_' || pu.gift_id, 'rmg_payout_' || p.id,
       'gift', pu.gift_id
FROM stripe_payouts p
JOIN stripe_staged_charges c ON c.stripe_payout_id = p.id
JOIN payment_units pu ON pu.stripe_charge_id = c.id
WHERE p.bank_deposit_id IS NOT NULL AND pu.gift_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM reconciliation_group_members m
    WHERE m.source_type = 'gift' AND m.source_id = pu.gift_id AND m.archived_at IS NULL
  )
ON CONFLICT (source_type, source_id) WHERE archived_at IS NULL DO NOTHING;

-- 2. Direct bank-deposit components → their payment-unit staged record → gift.
INSERT INTO reconciliation_groups (id, note, not_fundraising_reason)
SELECT 'rmg_component_' || c.id, 'Converted from bank deposit component',
       CASE WHEN c.exclusion_reason IS NOT NULL THEN c.exclusion_reason::text ELSE NULL END
FROM bank_deposit_components c
ON CONFLICT (id) DO NOTHING;

INSERT INTO reconciliation_group_members (id, group_id, source_type, source_id)
SELECT 'rmgm_component_bank_' || c.id, 'rmg_component_' || c.id, 'bank_transaction',
       d.source_bank_transaction_id
FROM bank_deposit_components c
JOIN bank_deposits d ON d.id = c.bank_deposit_id
WHERE d.source_bank_transaction_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM reconciliation_group_members m
    WHERE m.source_type = 'bank_transaction' AND m.source_id = d.source_bank_transaction_id
      AND m.archived_at IS NULL
  )
ON CONFLICT (source_type, source_id) WHERE archived_at IS NULL DO NOTHING;

INSERT INTO reconciliation_group_members (id, group_id, source_type, source_id)
SELECT 'rmgm_component_qbo_' || c.id, 'rmg_component_' || c.id, 'qbo_record',
       COALESCE(c.source_staged_payment_id, pu.source_staged_payment_id)
FROM bank_deposit_components c
JOIN payment_units pu ON pu.id = c.payment_unit_id
WHERE COALESCE(c.source_staged_payment_id, pu.source_staged_payment_id) IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM reconciliation_group_members m
    WHERE m.source_type = 'qbo_record'
      AND m.source_id = COALESCE(c.source_staged_payment_id, pu.source_staged_payment_id)
      AND m.archived_at IS NULL
  )
ON CONFLICT (source_type, source_id) WHERE archived_at IS NULL DO NOTHING;

INSERT INTO reconciliation_group_members (id, group_id, source_type, source_id)
SELECT 'rmgm_component_gift_' || c.id, 'rmg_component_' || c.id, 'gift', pu.gift_id
FROM bank_deposit_components c
JOIN payment_units pu ON pu.id = c.payment_unit_id
WHERE pu.gift_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM reconciliation_group_members m
    WHERE m.source_type = 'gift' AND m.source_id = pu.gift_id AND m.archived_at IS NULL
  )
ON CONFLICT (source_type, source_id) WHERE archived_at IS NULL DO NOTHING;

-- 3. Remaining unit↔gift ties without a bank component. These get an explicit
-- group now so the Step-2 review can add bank/QBO evidence without inventing a
-- second gift relationship.
INSERT INTO reconciliation_groups (id, note)
SELECT 'rmg_unit_' || pu.id, 'Converted from payment-unit gift tie'
FROM payment_units pu
WHERE pu.gift_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM bank_deposit_components c WHERE c.payment_unit_id = pu.id)
ON CONFLICT (id) DO NOTHING;

INSERT INTO reconciliation_group_members (id, group_id, source_type, source_id)
SELECT 'rmgm_unit_gift_' || pu.id, 'rmg_unit_' || pu.id, 'gift', pu.gift_id
FROM payment_units pu
WHERE pu.gift_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM bank_deposit_components c WHERE c.payment_unit_id = pu.id)
  AND NOT EXISTS (
    SELECT 1 FROM reconciliation_group_members m
    WHERE m.source_type = 'gift' AND m.source_id = pu.gift_id AND m.archived_at IS NULL
  )
ON CONFLICT (source_type, source_id) WHERE archived_at IS NULL DO NOTHING;

INSERT INTO reconciliation_group_members (id, group_id, source_type, source_id)
SELECT 'rmgm_unit_qbo_' || pu.id, 'rmg_unit_' || pu.id, 'qbo_record', pu.source_staged_payment_id
FROM payment_units pu
WHERE pu.gift_id IS NOT NULL AND pu.source_staged_payment_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM bank_deposit_components c WHERE c.payment_unit_id = pu.id)
  AND NOT EXISTS (
    SELECT 1 FROM reconciliation_group_members m
    WHERE m.source_type = 'qbo_record' AND m.source_id = pu.source_staged_payment_id AND m.archived_at IS NULL
  )
ON CONFLICT (source_type, source_id) WHERE archived_at IS NULL DO NOTHING;

INSERT INTO reconciliation_group_members (id, group_id, source_type, source_id)
SELECT 'rmgm_unit_charge_' || pu.id, 'rmg_unit_' || pu.id, 'stripe_charge', pu.stripe_charge_id
FROM payment_units pu
WHERE pu.gift_id IS NOT NULL AND pu.stripe_charge_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM bank_deposit_components c WHERE c.payment_unit_id = pu.id)
  AND NOT EXISTS (
    SELECT 1 FROM reconciliation_group_members m
    WHERE m.source_type = 'stripe_charge' AND m.source_id = pu.stripe_charge_id AND m.archived_at IS NULL
  )
ON CONFLICT (source_type, source_id) WHERE archived_at IS NULL DO NOTHING;

-- Review conflicts rather than guessing: any candidate source that remains
-- absent from the converted group belongs to a more specific group already.
