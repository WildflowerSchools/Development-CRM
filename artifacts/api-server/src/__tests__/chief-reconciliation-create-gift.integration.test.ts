import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * create_gift in the reconciliation fixes (doc "CRM server changes for the
 * Claude skills", change 4): Claude may create a CRM gift tied to money that is
 * already in the CRM, through the same preview / fingerprint / apply / undo,
 * and never a bank, QuickBooks, Stripe or Donorbox record.
 */
const RAW_DB_URL = process.env.DATABASE_URL;
const HAS_DB = !!RAW_DB_URL && !/test:test@localhost:5432\/test/.test(RAW_DB_URL);
const RUN = `recon_gift_${Date.now()}`;
const TEAM = { id: `${RUN}_team`, email: `${RUN}_team@example.test`, role: "team_member" };
const ORG = `${RUN}_org`;
const OTHER_ORG = `${RUN}_other_org`;
const BANK = `${RUN}_bank`;
const BANK_PLEDGE = `${RUN}_bank_pledge`;
const BANK_OPEN = `${RUN}_bank_open`;
const QBO = `${RUN}_qbo`;
const PLEDGE = `${RUN}_pledge`;
const OPEN_OPP = `${RUN}_open_opp`;
const EXPECTED = `${RUN}_expected`;

let db: (typeof import("@workspace/db"))["db"];
let sql: (typeof import("drizzle-orm"))["sql"];
let call: (name: string, raw: unknown) => Promise<unknown>;
const created: string[] = [];

type Preview = { fingerprint: string; after: Record<string, { status: string }>; warnings: string[]; effects: Array<{ type: string }> };
async function proposeAndApply(actions: unknown[]) {
  const preview = await call("propose_reconciliation_fixes", { actions }) as Preview;
  const applied = await call("apply_reconciliation_fixes", { actions, fingerprint: preview.fingerprint }) as {
    changeSetId: string; createdGifts?: string[]; groups: Record<string, { status: string }>;
  };
  created.push(...(applied.createdGifts ?? []));
  return { preview, applied };
}

beforeAll(async () => {
  if (!HAS_DB) return;
  ({ db } = await import("@workspace/db"));
  ({ sql } = await import("drizzle-orm"));
  const { callChiefReconciliation } = await import("../lib/chiefReconciliationTools");
  call = (name, raw) => callChiefReconciliation(name as never, raw, TEAM as never) as Promise<unknown>;
  await db.execute(sql`INSERT INTO users (id, clerk_id, email, role)
    VALUES (${TEAM.id}, ${`clerk_${TEAM.id}`}, ${TEAM.email}, 'team_member'::user_role)`);
  await db.execute(sql`INSERT INTO organizations (id, name) VALUES (${ORG}, ${`${RUN} Foundation`}), (${OTHER_ORG}, ${`${RUN} Other`})`);
  for (const [id, amount, day] of [[BANK, "500.00", "10"], [BANK_PLEDGE, "400.00", "11"], [BANK_OPEN, "150.00", "12"]]) {
    await db.execute(sql`INSERT INTO bank_transactions (id, source, source_file, txn_date, deposit, dedup_key)
      VALUES (${id}, 'bank_csv_export', 'fixture.csv', ${`2098-06-${day}`}, ${amount}::numeric, ${`${RUN}|${id}`})`);
  }
  await db.execute(sql`INSERT INTO staged_payments (id, realm_id, qb_entity_type, qb_entity_id, qb_line_id, amount, date_received,
      classification_source, entity_source)
    VALUES (${QBO}, ${RUN}, 'sales_receipt', ${QBO}, '', 500.00, '2098-06-10', 'auto', 'auto')`);
  await db.execute(sql`INSERT INTO opportunities_and_pledges (id, name, organization_id, ask_amount, awarded_amount,
      commitment_path, verbal_commitment_at, pledge_committed_at, written_pledge, grant_letter_url)
    VALUES (${PLEDGE}, ${`${RUN} pledge`}, ${ORG}, 1000, 1000, 'written_pledge', '2098-01-01', '2098-01-01', true, 'https://example.test/letter.pdf')`);
  await db.execute(sql`INSERT INTO pledge_allocations (id, pledge_or_opportunity_id, sub_amount)
    VALUES (${`${RUN}_pa1`}, ${PLEDGE}, 600), (${`${RUN}_pa2`}, ${PLEDGE}, 400)`);
  await db.execute(sql`INSERT INTO pledge_expected_payments (id, pledge_or_opportunity_id, expected_date, amount)
    VALUES (${EXPECTED}, ${PLEDGE}, '2098-06-01', 400)`);
  await db.execute(sql`INSERT INTO opportunities_and_pledges (id, name, organization_id, ask_amount)
    VALUES (${OPEN_OPP}, ${`${RUN} open ask`}, ${ORG}, 150)`);
}, 60_000);

afterAll(async () => {
  if (!HAS_DB) return;
  const groups = (await db.execute<{ group_id: string }>(sql`SELECT DISTINCT group_id FROM reconciliation_group_members
    WHERE source_id IN (${BANK}, ${BANK_PLEDGE}, ${BANK_OPEN}, ${QBO}) OR source_id = ANY(${`{${created.join(",")}}`}::text[])`)).rows
    .map((r) => r.group_id);
  for (const groupId of groups) {
    await db.execute(sql`DELETE FROM reconciliation_group_members WHERE group_id = ${groupId}`);
    await db.execute(sql`DELETE FROM reconciliation_groups WHERE id = ${groupId}`);
  }
  await db.execute(sql`DELETE FROM gift_allocations WHERE gift_id IN (SELECT id FROM gifts_and_payments
    WHERE organization_id IN (${ORG}, ${OTHER_ORG}))`);
  await db.execute(sql`DELETE FROM gifts_and_payments WHERE organization_id IN (${ORG}, ${OTHER_ORG})`);
  await db.execute(sql`DELETE FROM audit_log WHERE actor_user_id = ${TEAM.id}`);
  await db.execute(sql`DELETE FROM pledge_expected_payments WHERE pledge_or_opportunity_id = ${PLEDGE}`);
  await db.execute(sql`DELETE FROM pledge_allocations WHERE pledge_or_opportunity_id IN (${PLEDGE}, ${OPEN_OPP})`);
  await db.execute(sql`DELETE FROM opportunities_and_pledges WHERE id IN (${PLEDGE}, ${OPEN_OPP})`);
  await db.execute(sql`DELETE FROM staged_payments WHERE id = ${QBO}`);
  await db.execute(sql`DELETE FROM bank_transactions WHERE id IN (${BANK}, ${BANK_PLEDGE}, ${BANK_OPEN})`);
  await db.execute(sql`DELETE FROM organizations WHERE id IN (${ORG}, ${OTHER_ORG})`);
  await db.execute(sql`DELETE FROM users WHERE id = ${TEAM.id}`);
}, 60_000);

describe.skipIf(!HAS_DB)("create_gift reconciliation fix", () => {
  it("creates a gift with its allocations against a bank deposit, audited, and undo archives it", async () => {
    const actions = [{
      type: "create_gift", groupId: `implicit:bank_transaction:${BANK}`, donor: { organizationId: ORG },
      amount: "500.00", name: "Fixture gift",
      allocations: [{ amount: "300.00", intendedUsage: "gen_ops" }, { amount: "200.00", intendedUsage: "growth" }],
    }];
    const { preview, applied } = await proposeAndApply(actions);
    expect(Object.values(preview.after).map((g) => g.status)).toContain("not_booked");
    expect(preview.effects.map((e) => e.type)).toEqual(["create_group", "add_member", "create_gift", "add_member"]);
    expect(applied.createdGifts).toHaveLength(1);
    const giftId = applied.createdGifts![0];

    const [gift] = (await db.execute<{ amount: string; date_received: string; organization_id: string; owner_user_id: string }>(sql`
      SELECT amount::text, date_received::text, organization_id, owner_user_id FROM gifts_and_payments WHERE id = ${giftId}`)).rows;
    expect(gift).toMatchObject({ amount: "500.00", date_received: "2098-06-10", organization_id: ORG, owner_user_id: TEAM.id });
    const allocations = (await db.execute<{ sub_amount: string; intended_usage: string }>(sql`
      SELECT sub_amount::text, intended_usage::text FROM gift_allocations WHERE gift_id = ${giftId} ORDER BY sub_amount DESC`)).rows;
    expect(allocations).toEqual([{ sub_amount: "300.00", intended_usage: "gen_ops" }, { sub_amount: "200.00", intended_usage: "growth" }]);
    const group = await call("get_reconciliation_group", { sourceType: "gift", sourceId: giftId }) as {
      status: string; members: Array<{ sourceType: string; sourceId: string }>;
    };
    expect(group.status).toBe("not_booked");
    expect(group.members.map((m) => m.sourceId).sort()).toEqual([BANK, giftId].sort());
    const [audit] = (await db.execute<{ actor_user_id: string }>(sql`
      SELECT actor_user_id FROM audit_log WHERE entity_type = 'gift' AND entity_id = ${giftId} AND action = 'create'`)).rows;
    expect(audit.actor_user_id).toBe(TEAM.id);

    // Adding the QuickBooks record balances it; no source record is written.
    const balance = [{ type: "add_member", groupId: (await call("get_reconciliation_group", { sourceType: "gift", sourceId: giftId }) as { id: string }).id,
      sourceType: "qbo_record", sourceId: QBO }];
    const balanced = await proposeAndApply(balance);
    expect(Object.values(balanced.applied.groups).map((g) => g.status)).toContain("balanced");
    await call("undo_reconciliation_fixes", { changeSetId: balanced.applied.changeSetId });

    await call("undo_reconciliation_fixes", { changeSetId: applied.changeSetId });
    const [archived] = (await db.execute<{ archived: boolean }>(sql`
      SELECT archived_at IS NOT NULL AS archived FROM gifts_and_payments WHERE id = ${giftId}`)).rows;
    expect(archived.archived).toBe(true);
    const bankGroup = await call("get_reconciliation_group", { sourceType: "bank_transaction", sourceId: BANK }) as { id: string; status: string };
    expect(bankGroup).toMatchObject({ id: `implicit:bank_transaction:${BANK}`, status: "money_no_gift" });
  });

  it("refuses a gift with no money behind it, over the group's total, or with bad donor or allocations", async () => {
    const base = { type: "create_gift", donor: { organizationId: ORG }, amount: "100.00", allocations: [{ amount: "100.00" }] };
    const refused = async (action: Record<string, unknown>, pattern: RegExp) =>
      expect(call("propose_reconciliation_fixes", { actions: [action] })).rejects.toThrow(pattern);
    await refused({ ...base, groupId: `implicit:qbo_record:${QBO}` }, /holds the money/);
    await refused({ ...base, groupId: `implicit:bank_transaction:${BANK}`, amount: "500.01", allocations: [{ amount: "500.01" }] },
      /over its money/);
    await refused({ ...base, groupId: `implicit:bank_transaction:${BANK}`, allocations: [{ amount: "60.00" }] }, /add up to 60.00/);
    await refused({ ...base, groupId: `implicit:bank_transaction:${BANK}`, donor: { organizationId: ORG, personId: "x" } }, /exactly one donor/);
    await refused({ ...base, groupId: `implicit:bank_transaction:${BANK}`, donor: { organizationId: `${RUN}_missing` } }, /donor was not found/);
    const { allocations: _a, ...noAllocations } = base;
    await refused({ ...noAllocations, groupId: `implicit:bank_transaction:${BANK}` }, /Give allocations/);
    await refused({ ...base, groupId: `implicit:bank_transaction:${BANK}`, opportunityId: PLEDGE, donor: { organizationId: OTHER_ORG } },
      /donor must be the opportunity's donor/);
    // Two gifts in one proposal that together exceed the deposit are refused too.
    await expect(call("propose_reconciliation_fixes", { actions: [
      { ...base, groupId: `implicit:bank_transaction:${BANK}`, amount: "300.00", allocations: [{ amount: "300.00" }] },
      { ...base, groupId: `implicit:bank_transaction:${BANK}`, amount: "300.00", allocations: [{ amount: "300.00" }] },
    ] })).rejects.toThrow(/over its money/);
    // One that fits after an earlier action promoted the same implicit group is fine.
    const fits = await call("propose_reconciliation_fixes", { actions: [
      { type: "set_group_note", groupId: `implicit:bank_transaction:${BANK}`, note: "fixture" },
      { ...base, groupId: `implicit:bank_transaction:${BANK}`, amount: "500.00", allocations: [{ amount: "500.00" }] },
    ] }) as Preview;
    expect(Object.values(fits.after).map((g) => g.status)).toContain("not_booked");
    const count = (await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM gifts_and_payments
      WHERE organization_id IN (${ORG}, ${OTHER_ORG}) AND archived_at IS NULL`)).rows[0].n;
    expect(count).toBe(0);
  });

  it("pays a pledge's expected payment, copying the pledge allocations, and undo re-derives the pledge", async () => {
    const actions = [{
      type: "create_gift", groupId: `implicit:bank_transaction:${BANK_PLEDGE}`, donor: { organizationId: ORG },
      amount: "400.00", expectedPaymentId: EXPECTED,
    }];
    const { preview, applied } = await proposeAndApply(actions);
    expect(preview.warnings.join(" ")).toMatch(/copied from the pledge/);
    const giftId = applied.createdGifts![0];
    const [gift] = (await db.execute<{ opportunity_id: string }>(sql`SELECT opportunity_id FROM gifts_and_payments WHERE id = ${giftId}`)).rows;
    expect(gift.opportunity_id).toBe(PLEDGE);
    const sum = (await db.execute<{ total: string }>(sql`SELECT sum(sub_amount)::text AS total FROM gift_allocations WHERE gift_id = ${giftId}`)).rows[0];
    expect(Number(sum.total)).toBe(400);
    const paid = async () => Number((await db.execute<{ paid: string }>(sql`SELECT paid::text FROM opportunities_and_pledges WHERE id = ${PLEDGE}`)).rows[0].paid);
    expect(await paid()).toBe(400);
    await call("undo_reconciliation_fixes", { changeSetId: applied.changeSetId });
    expect(await paid()).toBe(0);
  });

  it("an open opportunity must say whether it became a gift or a pledge; undo restores it", async () => {
    const action = {
      type: "create_gift", groupId: `implicit:bank_transaction:${BANK_OPEN}`, donor: { organizationId: ORG },
      amount: "150.00", opportunityId: OPEN_OPP, allocations: [{ amount: "150.00" }],
    };
    await expect(call("propose_reconciliation_fixes", { actions: [action] })).rejects.toThrow(/still open/);
    const { applied } = await proposeAndApply([{ ...action, opportunityTransition: "gift" }]);
    const awarded = async () => (await db.execute<{ awarded: string | null }>(sql`
      SELECT awarded_amount::text AS awarded FROM opportunities_and_pledges WHERE id = ${OPEN_OPP}`)).rows[0].awarded;
    expect(await awarded()).toBe("150.00");
    await call("undo_reconciliation_fixes", { changeSetId: applied.changeSetId });
    expect(await awarded()).toBeNull();
  });

  it("offers no connector tool that creates bank, QuickBooks, Stripe or Donorbox records", async () => {
    const { chiefToolsForRole } = await import("../lib/chiefOfStaffToolAccess");
    const { fixAction } = await import("../lib/reconciliationFixes");
    for (const role of ["admin", "team_member", "finance"] as const) {
      const writers = chiefToolsForRole(role).map((t) => t.name).filter((n) => /^(create|add|record|import)_/.test(n));
      expect(writers.filter((n) => /bank|deposit|stripe|donorbox|qbo|quickbooks|payout|charge/.test(n))).toEqual([]);
    }
    const fixTypes = fixAction.options.map((o) => o.shape.type.value);
    expect(fixTypes.filter((t) => t.startsWith("create_"))).toEqual(["create_group", "create_gift", "create_qbo_todo"]);
  });
});
