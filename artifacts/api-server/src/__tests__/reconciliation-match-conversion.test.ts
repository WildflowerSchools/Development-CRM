import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { deriveReconciliationMatchStatus } from "../lib/reconciliationMatchStatus";

const HAS_DB = !!process.env.DATABASE_URL
  && !/test:test@localhost:5432\/test/.test(process.env.DATABASE_URL);
const conversion = readFileSync(
  new URL("../../../../lib/db/migrations/0298_reconciliation_match_groups_conversion.sql", import.meta.url),
  "utf8",
);

async function withConversion(
  seed: (tx: (typeof import("@workspace/db"))["db"]) => Promise<void>,
) {
  const { db } = await import("@workspace/db");
  return db.transaction(async (tx) => {
    // The conversion only needs these columns. Shadowing the production tables
    // lets this test execute the exact human-run SQL with no development data
    // mutation and no dependency on unrelated historical rows.
    await tx.execute(sql.raw(`
      CREATE TEMP TABLE reconciliation_groups (
        id text PRIMARY KEY, note text, not_fundraising_reason text
      ) ON COMMIT DROP;
      CREATE TEMP TABLE reconciliation_group_members (
        id text PRIMARY KEY, group_id text NOT NULL,
        source_type reconciliation_group_member_source_type NOT NULL, source_id text NOT NULL,
        archived_at timestamptz
      ) ON COMMIT DROP;
      CREATE UNIQUE INDEX reconciliation_group_members_active_source_uq
        ON reconciliation_group_members (source_type, source_id) WHERE archived_at IS NULL;
      CREATE TEMP TABLE source_links (
        id text, link_type text, stripe_charge_id text, qb_staged_payment_id text,
        donorbox_donation_id text, bank_deposit_id text, stripe_payout_id text
      ) ON COMMIT DROP;
      CREATE TEMP TABLE bank_deposits (
        id text, source_bank_transaction_id text
      ) ON COMMIT DROP;
      CREATE TEMP TABLE bank_deposit_components (
        id text, bank_deposit_id text, payment_unit_id text,
        source_staged_payment_id text, exclusion_reason text
      ) ON COMMIT DROP;
      CREATE TEMP TABLE bank_deposit_exclusions (
        id text, bank_deposit_id text, reason text
      ) ON COMMIT DROP;
      CREATE TEMP TABLE payment_units (
        id text, gift_id text, source_staged_payment_id text,
        stripe_charge_id text, donorbox_donation_id text
      ) ON COMMIT DROP;
      CREATE TEMP TABLE stripe_payouts (
        id text, bank_deposit_id text
      ) ON COMMIT DROP;
      CREATE TEMP TABLE stripe_staged_charges (
        id text, stripe_payout_id text
      ) ON COMMIT DROP;
    `));
    await seed(tx as unknown as (typeof import("@workspace/db"))["db"]);
    await tx.execute(sql.raw(conversion));
    return tx.execute<{
      group_id: string; source_type: string; source_id: string; note: string; not_fundraising_reason: string | null;
    }>(sql`
      SELECT m.group_id, m.source_type::text, m.source_id, g.note, g.not_fundraising_reason
      FROM reconciliation_group_members m
      JOIN reconciliation_groups g ON g.id = m.group_id
      ORDER BY m.group_id, m.source_type, m.source_id
    `);
  });
}

describe.skipIf(!HAS_DB)("0298 reconciliation match-group conversion", () => {
  it("converts payout/bank/charge evidence into one money-no-gift group", async () => {
    const rows = await withConversion(async (tx) => {
      await tx.execute(sql.raw(`
        INSERT INTO bank_deposits VALUES ('bd', 'bank');
        INSERT INTO stripe_payouts VALUES ('payout', 'bd');
        INSERT INTO stripe_staged_charges VALUES ('charge', 'payout');
      `));
    });
    expect(rows.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ group_id: "rmg_payout_payout", source_type: "bank_transaction", source_id: "bank" }),
      expect.objectContaining({ group_id: "rmg_payout_payout", source_type: "stripe_charge", source_id: "charge" }),
      expect.objectContaining({ group_id: "rmg_payout_payout", source_type: "stripe_payout", source_id: "payout" }),
    ]));
    expect(deriveReconciliationMatchStatus({
      bankTotal: 100, quickbooksTotal: 0, giftTotal: 0, feeAdjustments: 0,
      hasGift: false, allGiftsOffBooks: false,
    })).toMatchObject({ status: "money_no_gift", flags: ["not_booked"] });
  });

  it("converts components and payment-unit gift ties", async () => {
    const rows = await withConversion(async (tx) => {
      await tx.execute(sql.raw(`
        INSERT INTO bank_deposits VALUES ('bd', 'bank');
        INSERT INTO payment_units VALUES ('unit', 'gift', 'qbo', NULL, NULL);
        INSERT INTO bank_deposit_components VALUES ('component', 'bd', 'unit', NULL, NULL);
      `));
    });
    expect(rows.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ group_id: "rmg_component_component", source_type: "bank_transaction", source_id: "bank" }),
      expect.objectContaining({ group_id: "rmg_component_component", source_type: "qbo_record", source_id: "qbo" }),
      expect.objectContaining({ group_id: "rmg_component_component", source_type: "gift", source_id: "gift" }),
    ]));
  });

  it("converts each source-link family with its appropriate evidence", async () => {
    const rows = await withConversion(async (tx) => {
      await tx.execute(sql.raw(`
        INSERT INTO bank_deposits VALUES ('bd', 'bank');
        INSERT INTO source_links VALUES
          ('ct', 'charge_qb_tie', 'charge', 'qb-charge', NULL, NULL, NULL),
          ('cf', 'charge_fee_row', 'fee-charge', 'qb-fee', NULL, NULL, NULL),
          ('db', 'donorbox_qb', NULL, 'qb-donorbox', 'donorbox', NULL, NULL),
          ('qd', 'qbo_line_deposit', NULL, 'qb-deposit', NULL, 'bd', NULL);
      `));
    });
    for (const expected of [
      ["rmg_charge_qb_ct", "stripe_charge", "charge"],
      ["rmg_charge_fee_cf", "stripe_charge", "fee-charge"],
      ["rmg_donorbox_qb_db", "qbo_record", "qb-donorbox"],
      ["rmg_deposit_qbo_qd", "bank_transaction", "bank"],
    ]) {
      expect(rows.rows).toContainEqual(expect.objectContaining({
        group_id: expected[0], source_type: expected[1], source_id: expected[2],
      }));
    }
  });

  it("carries exclusions as not-fundraising groups", async () => {
    const rows = await withConversion(async (tx) => {
      await tx.execute(sql.raw(`
        INSERT INTO bank_deposits VALUES ('bd', 'bank');
        INSERT INTO bank_deposit_exclusions VALUES ('excluded', 'bd', 'other_revenue');
      `));
    });
    expect(rows.rows).toEqual([
      expect.objectContaining({
        group_id: "rmg_deposit_exclusion_excluded",
        source_type: "bank_transaction",
        source_id: "bank",
        not_fundraising_reason: "other_revenue",
      }),
    ]);
    expect(deriveReconciliationMatchStatus({
      bankTotal: 100, quickbooksTotal: 0, giftTotal: 0, feeAdjustments: 0,
      hasGift: false, allGiftsOffBooks: false, notFundraisingReason: "other_revenue",
    }).status).toBe("not_fundraising");
  });

  it("keeps the most-specific conflicting source claim and preserves all other links", async () => {
    const { db } = await import("@workspace/db");
    await db.transaction(async (tx) => {
      await tx.execute(sql.raw(`
        CREATE TEMP TABLE reconciliation_groups (id text PRIMARY KEY, note text, not_fundraising_reason text) ON COMMIT DROP;
        CREATE TEMP TABLE reconciliation_group_members (id text PRIMARY KEY, group_id text NOT NULL, source_type reconciliation_group_member_source_type NOT NULL, source_id text NOT NULL, archived_at timestamptz) ON COMMIT DROP;
        CREATE UNIQUE INDEX reconciliation_group_members_active_source_uq ON reconciliation_group_members (source_type, source_id) WHERE archived_at IS NULL;
        CREATE TEMP TABLE source_links (id text, link_type text, stripe_charge_id text, qb_staged_payment_id text, donorbox_donation_id text, bank_deposit_id text, stripe_payout_id text) ON COMMIT DROP;
        CREATE TEMP TABLE bank_deposits (id text, source_bank_transaction_id text) ON COMMIT DROP;
        CREATE TEMP TABLE bank_deposit_components (id text, bank_deposit_id text, payment_unit_id text, source_staged_payment_id text, exclusion_reason text) ON COMMIT DROP;
        CREATE TEMP TABLE bank_deposit_exclusions (id text, bank_deposit_id text, reason text) ON COMMIT DROP;
        CREATE TEMP TABLE payment_units (id text, gift_id text, source_staged_payment_id text, stripe_charge_id text, donorbox_donation_id text) ON COMMIT DROP;
        CREATE TEMP TABLE stripe_payouts (id text, bank_deposit_id text) ON COMMIT DROP;
        CREATE TEMP TABLE stripe_staged_charges (id text, stripe_payout_id text) ON COMMIT DROP;
        INSERT INTO source_links VALUES
          ('specific', 'charge_qb_tie', 'charge', 'qb-a', NULL, NULL, NULL),
          ('broad', 'charge_fee_row', 'charge', 'qb-b', NULL, NULL, NULL);
      `));
      await tx.execute(sql.raw(conversion));
      const conflict = await tx.execute(sql`
        SELECT kept_link_type, dropped_links
        FROM reconciliation_match_conversion_conflicts
        WHERE source_type = 'stripe_charge' AND source_id = 'charge'
      `);
      expect(conflict.rows[0]).toMatchObject({
        kept_link_type: "charge_qb_tie",
        dropped_links: [expect.objectContaining({ link_type: "charge_fee_row" })],
      });
      const grouped = await tx.execute(sql`
        SELECT count(*)::int AS count FROM reconciliation_group_members
        WHERE source_type = 'stripe_charge' AND source_id = 'charge' AND archived_at IS NULL
      `);
      expect(grouped.rows[0]).toEqual({ count: 1 });
      const qbo = await tx.execute(sql`
        SELECT count(*)::int AS count FROM reconciliation_group_members
        WHERE source_type = 'qbo_record' AND source_id IN ('qb-a', 'qb-b')
      `);
      expect(qbo.rows[0]).toEqual({ count: 2 });
    });
  });
});
