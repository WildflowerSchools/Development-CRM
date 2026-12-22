-- migrate: schema
-- Additive and idempotent. How much of an allocation must pay for new expenses
-- that aren't in the current forecast. NULL = nobody has said; 0 = none.
ALTER TABLE pledge_allocations ADD COLUMN IF NOT EXISTS new_expense_amount numeric(14, 2);
ALTER TABLE gift_allocations ADD COLUMN IF NOT EXISTS new_expense_amount numeric(14, 2);
