import { afterAll, beforeAll, describe, expect, it } from "vitest";

const RAW_DB_URL = process.env.DATABASE_URL;
const HAS_DB = !!RAW_DB_URL && !/test:test@localhost:5432\/test/.test(RAW_DB_URL);
const RUN = `chief_recon_${Date.now()}`;
const TEAM = { id: `${RUN}_team`, email: `${RUN}_team@example.test`, role: "team_member" };
const FINANCE = { id: `${RUN}_finance`, email: `${RUN}_finance@example.test`, role: "finance" };
const ORG = `${RUN}_org`;
const ANON_ORG = `${RUN}_anon_org`;
const GIFT = `${RUN}_gift`;
const ANON_GIFT = `${RUN}_anon_gift`;
const BANK = `${RUN}_bank`;
const QBO = `${RUN}_qbo`;

let db: (typeof import("@workspace/db"))["db"];
let sql: (typeof import("drizzle-orm"))["sql"];
// Results are cast per tool below, so the helper returns unknown.
let call: (name: string, raw: unknown, principal: unknown) => Promise<unknown>;

beforeAll(async () => {
  if (!HAS_DB) return;
  ({ db } = await import("@workspace/db"));
  ({ sql } = await import("drizzle-orm"));
  const { callChiefReconciliation } = await import("../lib/chiefReconciliationTools");
  call = (name, raw, principal) =>
    callChiefReconciliation(name as never, raw, principal as never) as Promise<unknown>;
  for (const user of [TEAM, FINANCE]) {
    await db.execute(sql`INSERT INTO users (id, clerk_id, email, role)
      VALUES (${user.id}, ${`clerk_${user.id}`}, ${user.email}, ${user.role}::user_role)`);
  }
  await db.execute(sql`INSERT INTO organizations (id, name) VALUES (${ORG}, ${`${RUN} Visible Foundation`})`);
  await db.execute(sql`INSERT INTO organizations (id, name, anonymous, owner_user_id)
    VALUES (${ANON_ORG}, ${`${RUN} Secret Donor`}, true, ${FINANCE.id})`);
  await db.execute(sql`INSERT INTO gifts_and_payments (id, name, organization_id, amount, date_received)
    VALUES (${GIFT}, ${`${RUN} Visible gift`}, ${ORG}, 250.00, '2098-05-01')`);
  await db.execute(sql`INSERT INTO gifts_and_payments (id, name, organization_id, amount, date_received)
    VALUES (${ANON_GIFT}, ${`${RUN} Secret Donor gift`}, ${ANON_ORG}, 75.00, '2098-05-03')`);
  await db.execute(sql`INSERT INTO bank_transactions (id, source, source_file, txn_date, deposit, dedup_key)
    VALUES (${BANK}, 'bank_csv_export', 'fixture.csv', '2098-05-04', 250.00, ${`${RUN}|bank`})`);
  await db.execute(sql`INSERT INTO staged_payments (id, realm_id, qb_entity_type, qb_entity_id, qb_line_id, amount, date_received,
      classification_source, entity_source)
    VALUES (${QBO}, ${RUN}, 'sales_receipt', ${QBO}, '', 250.00, '2098-05-04', 'auto', 'auto')`);
}, 60_000);

afterAll(async () => {
  if (!HAS_DB) return;
  const groups = (await db.execute<{ group_id: string }>(sql`SELECT DISTINCT group_id FROM reconciliation_group_members
    WHERE source_id IN (${GIFT}, ${ANON_GIFT}, ${BANK}, ${QBO})`)).rows.map((r) => r.group_id);
  for (const groupId of groups) {
    await db.execute(sql`DELETE FROM qbo_todo_items WHERE group_id = ${groupId}`);
    await db.execute(sql`DELETE FROM reconciliation_group_adjustments WHERE group_id = ${groupId}`);
    await db.execute(sql`DELETE FROM reconciliation_group_members WHERE group_id = ${groupId}`);
    await db.execute(sql`DELETE FROM reconciliation_groups WHERE id = ${groupId}`);
  }
  await db.execute(sql`DELETE FROM audit_log WHERE actor_user_id IN (${TEAM.id}, ${FINANCE.id})`);
  await db.execute(sql`DELETE FROM staged_payments WHERE id = ${QBO}`);
  await db.execute(sql`DELETE FROM bank_transactions WHERE id = ${BANK}`);
  await db.execute(sql`DELETE FROM gifts_and_payments WHERE id IN (${GIFT}, ${ANON_GIFT})`);
  await db.execute(sql`DELETE FROM organizations WHERE id IN (${ORG}, ${ANON_ORG})`);
  await db.execute(sql`DELETE FROM users WHERE id IN (${TEAM.id}, ${FINANCE.id})`);
}, 60_000);

describe.skipIf(!HAS_DB)("reconciliation connector tools", () => {
  it("finds the gift for a bank deposit, then a team member groups them, and undoes it", async () => {
    const search = await call("search_reconciliation_matches", { sourceType: "bank_transaction", sourceId: BANK }, TEAM) as {
      candidates: Array<{ kind: string; groupIds: string[]; resultingStatus: string }>;
    };
    const match = search.candidates.find((c) => c.groupIds.includes(`implicit:gift:${GIFT}`));
    expect(match).toMatchObject({ kind: "exact", resultingStatus: "not_booked" });

    const actions = [{ type: "merge_groups", fromGroupId: `implicit:gift:${GIFT}`, intoGroupId: `implicit:bank_transaction:${BANK}` }];
    const preview = await call("propose_reconciliation_fixes", { actions }, TEAM) as {
      fingerprint: string; canApply: boolean; after: Record<string, { status: string }>;
    };
    expect(preview.canApply).toBe(true);
    expect(Object.values(preview.after).map((g) => g.status)).toContain("not_booked");

    const applied = await call("apply_reconciliation_fixes", { actions, fingerprint: preview.fingerprint }, TEAM) as {
      changeSetId: string;
    };
    const group = await call("get_reconciliation_group", { sourceType: "gift", sourceId: GIFT }, TEAM) as {
      id: string; status: string; members: Array<{ sourceId: string }>; history: unknown[];
    };
    expect(group.status).toBe("not_booked");
    expect(group.members.map((m) => m.sourceId).sort()).toEqual([BANK, GIFT].sort());
    expect(group.history.length).toBeGreaterThan(0);

    await expect(call("apply_reconciliation_fixes", { actions, fingerprint: preview.fingerprint }, TEAM)).rejects.toThrow();

    await call("undo_reconciliation_fixes", { changeSetId: applied.changeSetId }, TEAM);
    const after = await call("get_reconciliation_group", { sourceType: "gift", sourceId: GIFT }, TEAM) as { id: string };
    expect(after.id).toBe(`implicit:gift:${GIFT}`);
    await expect(call("undo_reconciliation_fixes", { changeSetId: applied.changeSetId }, TEAM)).rejects.toThrow(/already undone/);
  });

  it("keeps QuickBooks moves finance-only and balances once the record joins", async () => {
    const setup = [
      { type: "create_group", ref: "g" },
      { type: "add_member", groupId: "new:g", sourceType: "bank_transaction", sourceId: BANK },
      { type: "add_member", groupId: "new:g", sourceType: "gift", sourceId: GIFT },
      { type: "add_member", groupId: "new:g", sourceType: "qbo_record", sourceId: QBO },
    ];
    const teamPreview = await call("propose_reconciliation_fixes", { actions: setup }, TEAM) as {
      fingerprint: string; canApply: boolean; financeRequired: string[];
    };
    expect(teamPreview.canApply).toBe(false);
    expect(teamPreview.financeRequired.join(" ")).toMatch(/QuickBooks/);
    await expect(call("apply_reconciliation_fixes", { actions: setup, fingerprint: teamPreview.fingerprint }, TEAM))
      .rejects.toThrow(/finance/i);

    const financePreview = await call("propose_reconciliation_fixes", { actions: setup }, FINANCE) as {
      fingerprint: string; after: Record<string, { status: string }>;
    };
    expect(Object.values(financePreview.after).map((g) => g.status)).toContain("balanced");
    await call("apply_reconciliation_fixes", { actions: setup, fingerprint: financePreview.fingerprint }, FINANCE);
    const group = await call("get_reconciliation_group", { sourceType: "qbo_record", sourceId: QBO }, FINANCE) as { id: string; status: string };
    expect(group.status).toBe("balanced");

    const todo = [{ type: "create_qbo_todo", groupId: group.id, kind: "correct", instructions: { memo: "fixture" } }];
    const todoPreview = await call("propose_reconciliation_fixes", { actions: todo }, TEAM) as { fingerprint: string; canApply: boolean };
    expect(todoPreview.canApply).toBe(true);
    await call("apply_reconciliation_fixes", { actions: todo, fingerprint: todoPreview.fingerprint }, TEAM);
    const todos = await call("list_qbo_todos", {}, TEAM) as { rows: Array<{ id: string; group_id: string }> };
    const mine = todos.rows.find((t) => t.group_id === group.id)!;
    await expect(call("close_qbo_todo", { todoId: mine.id, outcome: "entered", note: "JE 1" }, TEAM)).rejects.toThrow(/finance/i);
    await expect(call("close_qbo_todo", { todoId: mine.id, outcome: "entered", note: "JE 1" }, FINANCE))
      .resolves.toMatchObject({ outcome: "entered" });
  });

  it("masks anonymous donors for people who can't see them", async () => {
    const forTeam = await call("list_reconciliation_gifts", { from: "2098-05-01", to: "2098-05-31" }, TEAM) as { rows: Array<{ id: string; donor_name: string; name: string }> };
    const anonForTeam = forTeam.rows.find((r) => r.id === ANON_GIFT)!;
    expect(anonForTeam.donor_name).toBe("Anonymous");
    expect(anonForTeam.name).toBe("Anonymous");
    // Searching by the real name must not reveal the anonymous gift to the team.
    const byName = await call("list_reconciliation_gifts", { donor: `${RUN} Secret` }, TEAM) as { rows: Array<{ id: string }> };
    expect(byName.rows.some((r) => r.id === ANON_GIFT)).toBe(false);
    const forOwner = await call("get_reconciliation_gift", { giftId: ANON_GIFT }, FINANCE) as { donor_name: string };
    expect(forOwner.donor_name).toBe(`${RUN} Secret Donor`);
  });

  it("refuses to run without per-person sign-in", async () => {
    await expect(call("reconciliation_status", {}, undefined)).rejects.toThrow(/per-person/);
    const status = await call("reconciliation_status", { from: "2098-05-01", to: "2098-05-31" }, TEAM) as { totalGroups: number };
    expect(status.totalGroups).toBeGreaterThan(0);
  });
});
