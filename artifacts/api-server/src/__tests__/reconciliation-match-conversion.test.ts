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
const rebuild = readFileSync(
  new URL("../../../../lib/db/migrations/0299_rebuild_reconciliation_match_group_components.sql", import.meta.url),
  "utf8",
).replace("\\ir 0298_reconciliation_match_groups_conversion.sql", conversion);
const exclusionPortions = readFileSync(
  new URL("../../../../lib/db/migrations/0301_reconciliation_match_group_exclusion_portions.sql", import.meta.url),
  "utf8",
);

async function withExcludedPortions(
  seed: (tx: (typeof import("@workspace/db"))["db"]) => Promise<void>,
  runs = 1,
) {
  const { db } = await import("@workspace/db");
  return db.transaction(async (tx) => {
    await tx.execute(sql.raw(`
      CREATE TEMP TABLE reconciliation_groups (
        id text PRIMARY KEY, archived_at timestamptz,
        created_by_user_id text, updated_by_user_id text
      ) ON COMMIT DROP;
      CREATE TEMP TABLE reconciliation_group_members (
        id text PRIMARY KEY, group_id text NOT NULL,
        source_type reconciliation_group_member_source_type NOT NULL, source_id text NOT NULL,
        created_by_user_id text, archived_at timestamptz
      ) ON COMMIT DROP;
      CREATE TEMP TABLE reconciliation_group_adjustments (
        id text PRIMARY KEY, group_id text NOT NULL, gift_id text,
        kind reconciliation_group_adjustment_kind NOT NULL, amount numeric NOT NULL,
        source reconciliation_group_adjustment_source NOT NULL, note text, archived_at timestamptz
      ) ON COMMIT DROP;
      CREATE TEMP TABLE reconciliation_group_conversion_reviews (
        id text PRIMARY KEY, group_id text NOT NULL, kind text NOT NULL,
        details jsonb NOT NULL DEFAULT '{}'::jsonb, created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT reconciliation_group_conversion_reviews_group_kind_uq UNIQUE (group_id, kind)
      ) ON COMMIT DROP;
      CREATE TEMP TABLE qbo_todo_items (group_id text) ON COMMIT DROP;
      CREATE TEMP TABLE bank_deposits (id text, source_bank_transaction_id text) ON COMMIT DROP;
      CREATE TEMP TABLE bank_deposit_components (
        id text, bank_deposit_id text, amount numeric, exclusion_reason text, exclusion_note text
      ) ON COMMIT DROP;
      CREATE TEMP TABLE bank_deposit_exclusions (id text, bank_deposit_id text, reason text) ON COMMIT DROP;
    `));
    await seed(tx as unknown as (typeof import("@workspace/db"))["db"]);
    for (let run = 0; run < runs; run += 1) {
      await tx.execute(sql.raw(exclusionPortions));
      if (run < runs - 1) {
        await tx.execute(sql.raw(`
          DROP TABLE reconciliation_match_exclusion_portion_targets;
        `));
      }
    }
    const [adjustments, reviews, activeGroups] = await Promise.all([
      tx.execute(sql`SELECT group_id, kind::text, amount::text, source::text, note
        FROM reconciliation_group_adjustments WHERE archived_at IS NULL ORDER BY id`),
      tx.execute(sql`SELECT group_id, kind FROM reconciliation_group_conversion_reviews ORDER BY id`),
      tx.execute(sql`SELECT id FROM reconciliation_groups WHERE archived_at IS NULL ORDER BY id`),
    ]);
    return { adjustments: adjustments.rows, reviews: reviews.rows, activeGroups: activeGroups.rows };
  });
}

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
        id text PRIMARY KEY, note text, not_fundraising_reason text, archived_at timestamptz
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

async function withRebuild(
  seed: (tx: (typeof import("@workspace/db"))["db"]) => Promise<void>,
  runs = 1,
) {
  const { db } = await import("@workspace/db");
  return db.transaction(async (tx) => {
    await tx.execute(sql.raw(`
      CREATE TEMP TABLE reconciliation_groups (
        id text PRIMARY KEY, note text, not_fundraising_reason text, archived_at timestamptz,
        created_by_user_id text, updated_by_user_id text
      ) ON COMMIT DROP;
      CREATE TEMP TABLE reconciliation_group_members (
        id text PRIMARY KEY, group_id text NOT NULL,
        source_type reconciliation_group_member_source_type NOT NULL, source_id text NOT NULL,
        created_by_user_id text, archived_at timestamptz
      ) ON COMMIT DROP;
      CREATE UNIQUE INDEX reconciliation_group_members_active_source_uq
        ON reconciliation_group_members (source_type, source_id) WHERE archived_at IS NULL;
      CREATE TEMP TABLE reconciliation_group_adjustments (group_id text, archived_at timestamptz) ON COMMIT DROP;
      CREATE TEMP TABLE qbo_todo_items (group_id text) ON COMMIT DROP;
      CREATE TEMP TABLE source_links (
        id text, link_type text, stripe_charge_id text, qb_staged_payment_id text,
        donorbox_donation_id text, bank_deposit_id text, stripe_payout_id text
      ) ON COMMIT DROP;
      CREATE TEMP TABLE bank_deposits (id text, source_bank_transaction_id text) ON COMMIT DROP;
      CREATE TEMP TABLE bank_deposit_components (
        id text, bank_deposit_id text, payment_unit_id text, source_staged_payment_id text, exclusion_reason text
      ) ON COMMIT DROP;
      CREATE TEMP TABLE bank_deposit_exclusions (id text, bank_deposit_id text, reason text) ON COMMIT DROP;
      CREATE TEMP TABLE payment_units (
        id text, gift_id text, source_staged_payment_id text, stripe_charge_id text, donorbox_donation_id text
      ) ON COMMIT DROP;
      CREATE TEMP TABLE stripe_payouts (id text, bank_deposit_id text) ON COMMIT DROP;
      CREATE TEMP TABLE stripe_staged_charges (id text, stripe_payout_id text) ON COMMIT DROP;
    `));
    await seed(tx as unknown as (typeof import("@workspace/db"))["db"]);
    let snapshots: Array<{ groups: number; members: number }> = [];
    for (let run = 0; run < runs; run += 1) {
      await tx.execute(sql.raw(rebuild));
      const snapshot = await tx.execute<{ groups: number; members: number }>(sql`
        SELECT
          (SELECT count(*)::int FROM reconciliation_groups WHERE archived_at IS NULL) AS groups,
          (SELECT count(*)::int FROM reconciliation_group_members WHERE archived_at IS NULL) AS members
      `);
      snapshots.push(snapshot.rows[0]!);
      if (run < runs - 1) {
        await tx.execute(sql.raw(`
          DROP TABLE reconciliation_match_component_rebuild_targets,
                     reconciliation_match_component_preserved_groups,
                     reconciliation_match_conversion_blocked_sources,
                     reconciliation_match_conversion_edges,
                     reconciliation_match_conversion_nodes,
                     reconciliation_match_conversion_exclusions,
                     reconciliation_match_conversion_arcs,
                     reconciliation_match_conversion_component_nodes,
                     reconciliation_match_conversion_components,
                     reconciliation_match_conversion_conflicts;
        `));
      }
    }
    const preserved = await tx.execute<{ id: string; reason: string }>(sql`
      SELECT id, reason FROM reconciliation_match_component_preserved_groups
    `);
    return { snapshots, preserved: preserved.rows };
  });
}

describe.skipIf(!HAS_DB)("0298 reconciliation match-group conversion", () => {
  it("brings a payout charge's gift into the payout component", async () => {
    const rows = await withConversion(async (tx) => {
      await tx.execute(sql.raw(`
        INSERT INTO bank_deposits VALUES ('bd', 'bank');
        INSERT INTO stripe_payouts VALUES ('payout', 'bd');
        INSERT INTO stripe_staged_charges VALUES ('charge', 'payout');
        INSERT INTO payment_units VALUES ('unit', 'gift', NULL, 'charge', NULL);
      `));
    });
    const component = rows.rows.filter((row) => row.group_id === rows.rows[0]?.group_id);
    expect(component).toEqual(expect.arrayContaining([
      expect.objectContaining({ source_type: "bank_transaction", source_id: "bank" }),
      expect.objectContaining({ source_type: "stripe_charge", source_id: "charge" }),
      expect.objectContaining({ source_type: "stripe_payout", source_id: "payout" }),
      expect.objectContaining({ source_type: "gift", source_id: "gift" }),
    ]));
    expect(deriveReconciliationMatchStatus({
      bankTotal: 100, quickbooksTotal: 100, giftTotal: 100, feeAdjustments: 0,
      hasGift: true, allGiftsOffBooks: false,
    })).toMatchObject({ status: "balanced" });
  });

  it("joins a gift paid through two direct deposits into one component", async () => {
    const rows = await withConversion(async (tx) => {
      await tx.execute(sql.raw(`
        INSERT INTO bank_deposits VALUES ('bd-one', 'bank-one'), ('bd-two', 'bank-two');
        INSERT INTO payment_units VALUES
          ('unit-one', 'gift', 'qbo-one', NULL, NULL),
          ('unit-two', 'gift', 'qbo-two', NULL, NULL);
        INSERT INTO bank_deposit_components VALUES
          ('component-one', 'bd-one', 'unit-one', NULL, NULL),
          ('component-two', 'bd-two', 'unit-two', NULL, NULL);
      `));
    });
    const groupsForGift = rows.rows.filter((row) => row.source_type === "gift" && row.source_id === "gift");
    expect(groupsForGift).toHaveLength(1);
    const groupId = groupsForGift[0]!.group_id;
    expect(rows.rows.filter((row) => row.group_id === groupId)).toEqual(expect.arrayContaining([
      expect.objectContaining({ source_type: "bank_transaction", source_id: "bank-one" }),
      expect.objectContaining({ source_type: "bank_transaction", source_id: "bank-two" }),
      expect.objectContaining({ source_type: "qbo_record", source_id: "qbo-one" }),
      expect.objectContaining({ source_type: "qbo_record", source_id: "qbo-two" }),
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
      ["stripe_charge", "charge"],
      ["stripe_charge", "fee-charge"],
      ["qbo_record", "qb-donorbox"],
      ["bank_transaction", "bank"],
    ]) {
      expect(rows.rows).toContainEqual(expect.objectContaining({
        source_type: expected[0], source_id: expected[1],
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

  it("logs an exclusion connected to a fundraising gift without splitting the component", async () => {
    const { db } = await import("@workspace/db");
    await db.transaction(async (tx) => {
      await tx.execute(sql.raw(`
        CREATE TEMP TABLE reconciliation_groups (id text PRIMARY KEY, note text, not_fundraising_reason text, archived_at timestamptz) ON COMMIT DROP;
        CREATE TEMP TABLE reconciliation_group_members (id text PRIMARY KEY, group_id text NOT NULL, source_type reconciliation_group_member_source_type NOT NULL, source_id text NOT NULL, archived_at timestamptz) ON COMMIT DROP;
        CREATE UNIQUE INDEX reconciliation_group_members_active_source_uq ON reconciliation_group_members (source_type, source_id) WHERE archived_at IS NULL;
        CREATE TEMP TABLE source_links (id text, link_type text, stripe_charge_id text, qb_staged_payment_id text, donorbox_donation_id text, bank_deposit_id text, stripe_payout_id text) ON COMMIT DROP;
        CREATE TEMP TABLE bank_deposits (id text, source_bank_transaction_id text) ON COMMIT DROP;
        CREATE TEMP TABLE bank_deposit_components (id text, bank_deposit_id text, payment_unit_id text, source_staged_payment_id text, exclusion_reason text) ON COMMIT DROP;
        CREATE TEMP TABLE bank_deposit_exclusions (id text, bank_deposit_id text, reason text) ON COMMIT DROP;
        CREATE TEMP TABLE payment_units (id text, gift_id text, source_staged_payment_id text, stripe_charge_id text, donorbox_donation_id text) ON COMMIT DROP;
        CREATE TEMP TABLE stripe_payouts (id text, bank_deposit_id text) ON COMMIT DROP;
        CREATE TEMP TABLE stripe_staged_charges (id text, stripe_payout_id text) ON COMMIT DROP;
        INSERT INTO bank_deposits VALUES ('bd', 'bank');
        INSERT INTO payment_units VALUES ('unit', 'gift', NULL, NULL, NULL);
        INSERT INTO bank_deposit_components VALUES ('component', 'bd', 'unit', NULL, 'other_revenue');
      `));
      await tx.execute(sql.raw(conversion));
      const conflict = await tx.execute(sql`
        SELECT category, kept_side, dropped_side
        FROM reconciliation_match_conversion_conflicts
        WHERE source_type = 'bank_transaction' AND source_id = 'bank'
      `);
      expect(conflict.rows[0]).toMatchObject({
        category: "exclusion_vs_fundraising_gift",
        kept_side: "fundraising_component",
        dropped_side: [expect.objectContaining({ source_reference: "bank_deposit_component:component" })],
      });
      const grouped = await tx.execute(sql`
        SELECT count(*)::int AS count FROM reconciliation_group_members
        WHERE source_type = 'bank_transaction' AND source_id = 'bank' AND archived_at IS NULL
      `);
      expect(grouped.rows[0]).toEqual({ count: 1 });
      const gift = await tx.execute(sql`
        SELECT not_fundraising_reason FROM reconciliation_groups
        WHERE id = (
          SELECT group_id FROM reconciliation_group_members
          WHERE source_type = 'gift' AND source_id = 'gift'
        )
      `);
      expect(gift.rows[0]).toEqual({ not_fundraising_reason: null });
    });
  });

  it("rebuilds an untouched converted group idempotently", async () => {
    const result = await withRebuild(async (tx) => {
      await tx.execute(sql.raw(`
        INSERT INTO reconciliation_groups VALUES ('rmg_old', 'old', NULL, NULL, NULL, NULL);
        INSERT INTO reconciliation_group_members VALUES ('rmgm_bank_transaction_bank', 'rmg_old', 'bank_transaction', 'bank', NULL, NULL);
        INSERT INTO bank_deposits VALUES ('bd', 'bank');
        INSERT INTO payment_units VALUES ('unit', 'gift', 'qbo', NULL, NULL);
        INSERT INTO bank_deposit_components VALUES ('component', 'bd', 'unit', NULL, NULL);
      `));
    }, 2);
    expect(result.snapshots).toEqual([
      { groups: 1, members: 3 },
      { groups: 1, members: 3 },
    ]);
  });

  it("preserves a conversion group with a human-added member", async () => {
    const result = await withRebuild(async (tx) => {
      await tx.execute(sql.raw(`
        INSERT INTO reconciliation_groups VALUES ('rmg_touched', 'keep', NULL, NULL, NULL, NULL);
        INSERT INTO reconciliation_group_members VALUES ('manual_member', 'rmg_touched', 'bank_transaction', 'bank', 'human', NULL);
      `));
    });
    expect(result.preserved).toContainEqual({ id: "rmg_touched", reason: "human_member_added" });
  });

  it("explains an excluded mixed-deposit component exactly once", async () => {
    const result = await withExcludedPortions(async (tx) => {
      await tx.execute(sql.raw(`
        INSERT INTO reconciliation_groups VALUES ('rmg_mixed', NULL, NULL, NULL);
        INSERT INTO reconciliation_group_members VALUES
          ('bank-member', 'rmg_mixed', 'bank_transaction', 'bank', NULL, NULL),
          ('gift-member', 'rmg_mixed', 'gift', 'gift', NULL, NULL);
        INSERT INTO bank_deposits VALUES ('deposit', 'bank');
        INSERT INTO bank_deposit_components VALUES
          ('excluded-component', 'deposit', 40.00, 'earned_income', 'program revenue');
      `));
    }, 2);
    expect(result.adjustments).toEqual([
      expect.objectContaining({
        group_id: "rmg_mixed",
        kind: "not_fundraising_portion",
        amount: "40.00",
        source: "conversion",
        note: "earned_income: program revenue",
      }),
    ]);
    expect(
      deriveReconciliationMatchStatus({
        bankTotal: 140, quickbooksTotal: 100, giftTotal: 100,
        feeAdjustments: 0, explainedBankPortions: 40,
        hasGift: true, allGiftsOffBooks: false,
      }).status,
    ).toBe("balanced");
  });

  it("reports a whole-deposit exclusion with gifts without adding an adjustment", async () => {
    const result = await withExcludedPortions(async (tx) => {
      await tx.execute(sql.raw(`
        INSERT INTO reconciliation_groups VALUES ('rmg_conflict', NULL, NULL, NULL);
        INSERT INTO reconciliation_group_members VALUES
          ('bank-member', 'rmg_conflict', 'bank_transaction', 'bank', NULL, NULL),
          ('gift-member', 'rmg_conflict', 'gift', 'gift', NULL, NULL);
        INSERT INTO bank_deposits VALUES ('deposit', 'bank');
        INSERT INTO bank_deposit_exclusions VALUES ('whole-deposit', 'deposit', 'other');
      `));
    });
    expect(result.adjustments).toEqual([]);
    expect(result.reviews).toEqual([
      { group_id: "rmg_conflict", kind: "needs_review_exclusion_with_gift" },
    ]);
  });

  it("leaves user-touched conversion groups alone", async () => {
    const result = await withExcludedPortions(async (tx) => {
      await tx.execute(sql.raw(`
        INSERT INTO reconciliation_groups VALUES ('rmg_touched', NULL, 'human', NULL);
        INSERT INTO reconciliation_group_members VALUES
          ('bank-member', 'rmg_touched', 'bank_transaction', 'bank', NULL, NULL),
          ('gift-member', 'rmg_touched', 'gift', 'gift', NULL, NULL);
        INSERT INTO bank_deposits VALUES ('deposit', 'bank');
        INSERT INTO bank_deposit_components VALUES
          ('excluded-component', 'deposit', 40.00, 'earned_income', NULL);
      `));
    });
    expect(result.adjustments).toEqual([]);
    expect(result.reviews).toEqual([]);
    expect(result.activeGroups).toEqual([{ id: "rmg_touched" }]);
  });
});
