import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

/**
 * new_expense_amount: how much of an allocation is for new expenses that are not
 * in the current forecast. Round-trips on both allocation types, is refused when
 * it exceeds the allocation, and follows a pledge onto its payments.
 *
 * Only `requireAuth` is mocked; routes and SQL are real production code.
 * Skips without a real DATABASE_URL.
 */

const RAW_DB_URL = process.env.DATABASE_URL;
const HAS_DB =
  !!RAW_DB_URL && !/test:test@localhost:5432\/test/.test(RAW_DB_URL);

const { TEST_USER_ID } = vi.hoisted(() => ({
  TEST_USER_ID: `new_exp_user_${Date.now()}`,
}));

vi.mock("../middlewares/requireAuth", () => ({
  requireAuth: (
    req: { appUser?: { id: string } },
    _res: unknown,
    next: () => void,
  ) => {
    req.appUser = { id: TEST_USER_ID };
    next();
  },
}));

const RUN = `newexp_${Date.now()}`;
const ORG_ID = `${RUN}_org`;

type Db = typeof import("@workspace/db");
let db: Db["db"];
let pool: Db["pool"];
let schema: {
  users: Db["users"];
  organizations: Db["organizations"];
  giftsAndPayments: Db["giftsAndPayments"];
  giftAllocations: Db["giftAllocations"];
  opportunitiesAndPledges: Db["opportunitiesAndPledges"];
  pledgeAllocations: Db["pledgeAllocations"];
};
let eqFn: typeof import("drizzle-orm").eq;
let server: Server;
let baseUrl = "";

const giftIds: string[] = [];
const oppIds: string[] = [];

async function api(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : {} };
}

async function seedGift(): Promise<string> {
  const r = await api("POST", "/gifts-and-payments", {
    name: `${RUN} gift`,
    organizationId: ORG_ID,
    amount: "100.00",
    dateReceived: "2099-01-15",
  });
  expect(r.status).toBe(201);
  const id = r.json.id as string;
  giftIds.push(id);
  return id;
}

async function seedOpp(): Promise<string> {
  const r = await api("POST", "/opportunities-and-pledges", {
    name: `${RUN} opp`,
    reportingRequired: false,
    organizationId: ORG_ID,
  });
  expect(r.status).toBe(201);
  const id = r.json.id as string;
  oppIds.push(id);
  return id;
}

beforeAll(async () => {
  if (!HAS_DB) return;
  const dbMod = await import("@workspace/db");
  const drizzle = await import("drizzle-orm");
  db = dbMod.db;
  pool = dbMod.pool;
  schema = {
    users: dbMod.users,
    organizations: dbMod.organizations,
    giftsAndPayments: dbMod.giftsAndPayments,
    giftAllocations: dbMod.giftAllocations,
    opportunitiesAndPledges: dbMod.opportunitiesAndPledges,
    pledgeAllocations: dbMod.pledgeAllocations,
  };
  eqFn = drizzle.eq;

  await db.insert(schema.users).values({
    id: TEST_USER_ID,
    clerkId: `clerk_${TEST_USER_ID}`,
    email: `${TEST_USER_ID}@wildflowerschools.org`,
    role: "admin",
  });
  await db.insert(schema.organizations).values({
    id: ORG_ID,
    name: `New Expense Test Org ${RUN}`,
  });

  const { default: app } = await import("../app");
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
}, 60_000);

afterAll(async () => {
  if (!HAS_DB) return;
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const id of giftIds) {
    await db.delete(schema.giftAllocations).where(eqFn(schema.giftAllocations.giftId, id));
    await db.delete(schema.giftsAndPayments).where(eqFn(schema.giftsAndPayments.id, id));
  }
  for (const id of oppIds) {
    await db
      .delete(schema.pledgeAllocations)
      .where(eqFn(schema.pledgeAllocations.pledgeOrOpportunityId, id));
    await db
      .delete(schema.opportunitiesAndPledges)
      .where(eqFn(schema.opportunitiesAndPledges.id, id));
  }
  await db.delete(schema.organizations).where(eqFn(schema.organizations.id, ORG_ID));
  await db.delete(schema.users).where(eqFn(schema.users.id, TEST_USER_ID));
}, 60_000);

describe.skipIf(!HAS_DB)("new-expense amount", () => {
  it("round-trips on a gift allocation and refuses more than the allocation", async () => {
    const giftId = await seedGift();
    const created = await api("POST", "/gift-allocations", {
      giftId,
      subAmount: "100.00",
      newExpenseAmount: "40.00",
    });
    expect(created.status).toBe(201);
    expect(created.json.newExpenseAmount).toBe("40.00");
    const path = `/gift-allocations/${created.json.id as string}`;

    const tooMuch = await api("PATCH", path, { newExpenseAmount: "100.01" });
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.json.error).toBe("new_expense_amount_exceeds_allocation");
    // Lowering the allocation below what is noted is refused too.
    expect((await api("PATCH", path, { subAmount: "30.00" })).status).toBe(400);

    const cleared = await api("PATCH", path, { newExpenseAmount: null });
    expect(cleared.status).toBe(200);
    expect(cleared.json.newExpenseAmount).toBeNull();

    const badCreate = await api("POST", "/gift-allocations", {
      giftId,
      subAmount: "10.00",
      newExpenseAmount: "11.00",
    });
    expect(badCreate.status).toBe(400);
  });

  it("follows an opportunity allocation onto its payments and a reduced plan", async () => {
    const oppId = await seedOpp();
    await db
      .update(schema.opportunitiesAndPledges)
      .set({ askAmount: "1000.00" })
      .where(eqFn(schema.opportunitiesAndPledges.id, oppId));
    await db
      .delete(schema.pledgeAllocations)
      .where(eqFn(schema.pledgeAllocations.pledgeOrOpportunityId, oppId));
    const created = await api("POST", "/pledge-allocations", {
      pledgeOrOpportunityId: oppId,
      subAmount: "1000.00",
      newExpenseAmount: "400.00",
    });
    expect(created.status).toBe(201);

    const { copyPledgeAllocationsToGift } = await import(
      "../lib/reconciliationCommit"
    );
    const shares: Array<string | null> = [];
    for (const amount of ["333.33", "666.67"]) {
      const giftId = `${RUN}_pay_${amount}`;
      giftIds.push(giftId);
      await db.insert(schema.giftsAndPayments).values({
        id: giftId,
        amount,
        organizationId: ORG_ID,
        opportunityId: oppId,
      });
      await db.transaction((tx) =>
        copyPledgeAllocationsToGift(tx, oppId, giftId, amount),
      );
      const [row] = await db
        .select()
        .from(schema.giftAllocations)
        .where(eqFn(schema.giftAllocations.giftId, giftId));
      shares.push(row!.newExpenseAmount);
    }
    expect(shares).toEqual(["133.33", "266.67"]);

    const reduced = await api(
      "POST",
      `/opportunities-and-pledges/${oppId}/reduce-plan-proportionally`,
      { askAmount: "300.00", awardedAmount: null },
    );
    expect(reduced.status).toBe(200);
    const [line] = await db
      .select()
      .from(schema.pledgeAllocations)
      .where(eqFn(schema.pledgeAllocations.id, created.json.id as string));
    expect(line).toMatchObject({ subAmount: "300.00", newExpenseAmount: "300.00" });
  });
});
