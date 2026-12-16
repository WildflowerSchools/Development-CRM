-- Additional match-group adjustment vocabulary for the legacy-conversion repair.
-- PostgreSQL requires ALTER TYPE ... ADD VALUE outside a transaction block.
-- Apply this file by itself, without psql -1, before 0301.

ALTER TYPE reconciliation_group_adjustment_kind
  ADD VALUE IF NOT EXISTS 'not_fundraising_portion';

ALTER TYPE reconciliation_group_adjustment_source
  ADD VALUE IF NOT EXISTS 'conversion';
