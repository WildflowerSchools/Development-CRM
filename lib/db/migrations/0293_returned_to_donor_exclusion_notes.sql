-- 0293: distinguish gifts returned by Wildflower from bank-returned wires,
-- and retain an optional human explanation on evidence-level exclusions.
--
-- Additive and idempotent. PostgreSQL enum changes must remain outside an
-- explicit transaction block; Publish applies this schema migration.

ALTER TYPE staged_payment_exclusion_reason
  ADD VALUE IF NOT EXISTS 'returned_to_donor';

ALTER TABLE staged_payments
  ADD COLUMN IF NOT EXISTS exclusion_note text;

ALTER TABLE stripe_staged_charges
  ADD COLUMN IF NOT EXISTS exclusion_note text;

ALTER TABLE bank_deposit_components
  ADD COLUMN IF NOT EXISTS exclusion_note text;
