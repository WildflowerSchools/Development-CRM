import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const RAW_DB_URL = process.env.DATABASE_URL;
const HAS_DB =
  !!RAW_DB_URL && !/test:test@localhost:5432\/test/.test(RAW_DB_URL);
const RUN = `signed_pledge_${Date.now()}`;
const USER_ID = `${RUN}_admin`;
const ORG_ID = `${RUN}_org`;
const FUND_ID = `${RUN}_fund`;
const FROZEN_FY_ID = `${RUN}_frozen_fy`;
let sequence = 0;
const nextId = (kind: string) => `${RUN}_${kind}_${++sequence}`;

vi.mock("@clerk/express", () => ({
  clerkMiddleware:
    () =>
    (_req: unknown, _res: unknown, next: () => void): void =>
      next(),
}));
vi.mock("../middlewares/requireAuth", () => ({
  requireAuth: (
    req: { appUser?: { id: string; role: string } },
    _res: unknown,
    next: () => void,
  ) => {
    req.appUser = { id: USER_ID, role: "admin" };
    next();
  },
}));

type DbModule = typeof import("@workspace/db");
let db: DbModule["db"];
let schema: DbModule;
let drizzle: typeof import("drizzle-orm");
let server: Server;
let baseUrl = "";
const opportunityIds: string[] = [];
const giftIds: string[] = [];

type SignedPledgeInput = {
  grantLetterUrl?: string;
  grantLetterFilename?: string;
  pledgeAmount?: string;
  pledgeCommittedAt?: string;
  allocations?: Array<Record<string, unknown>>;
  expectedPayments?: Array<Record<string, unknown>>;
};

function signedPledgeInput(
  overrides: SignedPledgeInput = {},
): Required<SignedPledgeInput> {
  return {
    grantLetterUrl: "https://example.org/signed-pledge.pdf",
    grantLetterFilename: "signed-pledge.pdf",
    pledgeAmount: "100.00",
    pledgeCommittedAt: "2193-02-15",
    allocations: [
      {
        subAmount: "100.00",
        entityId: FUND_ID,
        conditional: "unconditional",
        notes: "Pledge allocation",
      },
    ],
    expectedPayments: [
      {
        pledgeOrOpportunityId: "ignored-by-route",
        expectedDate: "2193-06-01",
        amount: "100.00",
        notes: "First installment",
      },
    ],
    ...overrides,
  };
}

async function post(id: string, body: SignedPledgeInput) {
  const response = await fetch(
    `${baseUrl}/api/opportunities-and-pledges/${id}/record-signed-pledge`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  return {
    status: response.status,
    json: (await response.json()) as Record<string, unknown>,
  };
}

async function seedOpportunity(
  values: Partial<typeof schema.opportunitiesAndPledges.$inferInsert> = {},
) {
  const id = nextId("opportunity");
  opportunityIds.push(id);
  await db.insert(schema.opportunitiesAndPledges).values({
    id,
    name: `Signed pledge ${id}`,
    organizationId: ORG_ID,
    askAmount: "100.00",
    stage: "in_conversation",
    ...values,
  });
  return id;
}

async function planRows(id: string) {
  const [allocations, payments] = await Promise.all([
    db
      .select()
      .from(schema.pledgeAllocations)
      .where(
        drizzle.eq(schema.pledgeAllocations.pledgeOrOpportunityId, id),
      ),
    db
      .select()
      .from(schema.pledgeExpectedPayments)
      .where(
        drizzle.eq(schema.pledgeExpectedPayments.pledgeOrOpportunityId, id),
      ),
  ]);
  return { allocations, payments };
}

beforeAll(async () => {
  if (!HAS_DB) return;
  schema = await import("@workspace/db");
  drizzle = await import("drizzle-orm");
  db = schema.db;
  await db.insert(schema.users).values({
    id: USER_ID,
    clerkId: `clerk_${USER_ID}`,
    email: `${USER_ID}@example.org`,
    role: "admin",
  });
  await db.insert(schema.organizations).values({
    id: ORG_ID,
    name: `Signed pledge tests ${RUN}`,
  });
  await db.insert(schema.entities).values({ id: FUND_ID, name: `Fund ${RUN}` });
  await db.insert(schema.fiscalYears).values({
    id: FROZEN_FY_ID,
    label: `Frozen signed pledge ${RUN}`,
    startDate: "2191-07-01",
    endDate: "2192-06-30",
    auditClosedAt: new Date(),
    auditClosedByUserId: USER_ID,
  });
  const { default: app } = await import("../app");
  server = await new Promise<Server>((resolve) => {
    const running = app.listen(0, () => resolve(running));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db
    .delete(schema.auditLog)
    .where(drizzle.like(schema.auditLog.entityId, `${RUN}%`));
  await db
    .delete(schema.giftsAndPayments)
    .where(drizzle.inArray(schema.giftsAndPayments.id, giftIds));
  await db
    .delete(schema.pledgeExpectedPayments)
    .where(
      drizzle.inArray(
        schema.pledgeExpectedPayments.pledgeOrOpportunityId,
        opportunityIds,
      ),
    );
  await db
    .delete(schema.pledgeAllocations)
    .where(
      drizzle.inArray(
        schema.pledgeAllocations.pledgeOrOpportunityId,
        opportunityIds,
      ),
    );
  await db
    .delete(schema.opportunitiesAndPledges)
    .where(drizzle.inArray(schema.opportunitiesAndPledges.id, opportunityIds));
  await db
    .delete(schema.fiscalYears)
    .where(drizzle.eq(schema.fiscalYears.id, FROZEN_FY_ID));
  await db
    .delete(schema.entities)
    .where(drizzle.eq(schema.entities.id, FUND_ID));
  await db
    .delete(schema.organizations)
    .where(drizzle.eq(schema.organizations.id, ORG_ID));
  await db.delete(schema.users).where(drizzle.eq(schema.users.id, USER_ID));
}, 60_000);

describe.skipIf(!HAS_DB)("record signed pledge", () => {
  it("finalizes the opportunity, commits allocations, and writes one audit entry", async () => {
    const id = await seedOpportunity();
    const result = await post(id, signedPledgeInput());
    expect(result.status).toBe(200);
    expect(result.json).toMatchObject({
      id,
      commitmentPath: "written_pledge",
      outcomeType: "pledge",
      status: "pledge",
    });
    const { allocations, payments } = await planRows(id);
    expect(allocations).toHaveLength(1);
    expect(allocations[0]).toMatchObject({
      subAmount: "100.00",
      status: "committed",
    });
    expect(payments).toHaveLength(1);
    const audit = await db
      .select({ summary: schema.auditLog.summary })
      .from(schema.auditLog)
      .where(drizzle.eq(schema.auditLog.entityId, id));
    expect(audit).toEqual([{ summary: "Recorded signed written pledge" }]);
  });

  it.each([
    [
      "no document",
      signedPledgeInput({ grantLetterUrl: "" }),
      "validation_error",
      400,
    ],
    [
      "allocation total mismatch",
      signedPledgeInput({ allocations: [{ subAmount: "99.00", entityId: FUND_ID }] }),
      "allocation_total_mismatch",
      409,
    ],
    [
      "allocation without a fund",
      signedPledgeInput({ allocations: [{ subAmount: "100.00" }] }),
      "allocation_fund_required",
      409,
    ],
    [
      "payment schedule total mismatch",
      signedPledgeInput({
        expectedPayments: [
          {
            pledgeOrOpportunityId: "ignored-by-route",
            expectedDate: "2192-06-01",
            amount: "99.00",
          },
        ],
      }),
      "payment_schedule_total_mismatch",
      409,
    ],
    [
      "zero payment",
      signedPledgeInput({
        expectedPayments: [
          {
            pledgeOrOpportunityId: "ignored-by-route",
            expectedDate: "2192-06-01",
            amount: "0.00",
          },
        ],
      }),
      "payment_schedule_amount_required",
      409,
    ],
    [
      "conditional allocation without text",
      signedPledgeInput({
        allocations: [
          {
            subAmount: "100.00",
            entityId: FUND_ID,
            conditional: "conditional_unspecified",
            conditions: "",
          },
        ],
      }),
      "condition_details_required",
      409,
    ],
  ])("rolls back when finalization fails: %s", async (_name, body, error, status) => {
    const id = await seedOpportunity();
    const result = await post(id, body);
    expect(result.status).toBe(status);
    expect(result.json).toMatchObject({ error });
    const [row] = await db
      .select()
      .from(schema.opportunitiesAndPledges)
      .where(drizzle.eq(schema.opportunitiesAndPledges.id, id));
    expect(row).toMatchObject({
      commitmentPath: null,
      pledgeCommittedAt: null,
      grantLetterUrl: null,
    });
    expect(await planRows(id)).toEqual({ allocations: [], payments: [] });
  });

  it.each([
    ["archived", { archivedAt: new Date() }, "opportunity_archived"],
    ["lost", { lossType: "lost" as const }, "opportunity_closed"],
    [
      "already a pledge",
      {
        commitmentPath: "written_pledge" as const,
        verbalCommitmentAt: "2192-01-01",
        pledgeCommittedAt: "2192-01-01",
        writtenPledge: true,
        grantLetterUrl: "https://example.org/existing-pledge.pdf",
        grantLetterFilename: "existing-pledge.pdf",
      },
      "pledge_already_finalized",
    ],
  ])("refuses an ineligible opportunity: %s", async (_name, values, error) => {
    const id = await seedOpportunity(values);
    const result = await post(id, signedPledgeInput());
    expect(result.status).toBe(409);
    expect(result.json).toMatchObject({ error });
  });

  it("refuses an opportunity with money already linked", async () => {
    const id = await seedOpportunity({ paid: "1.00" });
    const result = await post(id, signedPledgeInput());
    expect(result.status).toBe(409);
    expect(result.json).toMatchObject({ error: "gift_already_received" });
  });

  it("refuses a frozen fiscal year without writing a plan", async () => {
    const id = await seedOpportunity({ actualCompletionDate: "2192-02-01" });
    const result = await post(id, signedPledgeInput());
    expect(result.status).toBe(409);
    expect(result.json).toMatchObject({ error: "fiscal_year_frozen" });
    expect(await planRows(id)).toEqual({ allocations: [], payments: [] });
  });

  it("updates listed existing rows without losing their coding fields", async () => {
    const id = await seedOpportunity();
    const allocationId = nextId("coded_allocation");
    const paymentId = nextId("coded_payment");
    await db.insert(schema.pledgeAllocations).values({
      id: allocationId,
      pledgeOrOpportunityId: id,
      subAmount: "75.00",
      entityId: FUND_ID,
      grantYear: FROZEN_FY_ID,
      intendedUsage: "project",
      fundableProjectId: null,
      directToSchool: true,
      regionalRestrictionType: "donor_restricted",
      otherRestrictionType: "wf_restricted",
      timeRestrictionType: "donor_restricted",
      reimbursementType: "indirect",
      regionIds: ["region_preserved"],
      purposeVerbatim: "Original purpose",
      restrictionDescription: "Original restriction",
      status: "working",
      notes: "Old note",
    });
    await db.insert(schema.pledgeExpectedPayments).values({
      id: paymentId,
      pledgeOrOpportunityId: id,
      expectedDate: "2192-06-01",
      amount: "75.00",
      notes: "Old payment note",
    });
    const result = await post(
      id,
      signedPledgeInput({
        allocations: [
          {
            id: allocationId,
            subAmount: "100.00",
            notes: "Updated note",
          },
        ],
        expectedPayments: [
          {
            id: paymentId,
            pledgeOrOpportunityId: "ignored-by-route",
            expectedDate: "2192-07-01",
            amount: "100.00",
          },
        ],
      }),
    );
    expect(result.status).toBe(200);
    const { allocations, payments } = await planRows(id);
    expect(allocations[0]).toMatchObject({
      id: allocationId,
      subAmount: "100.00",
      grantYear: FROZEN_FY_ID,
      intendedUsage: "project",
      directToSchool: true,
      regionalRestrictionType: "donor_restricted",
      otherRestrictionType: "wf_restricted",
      timeRestrictionType: "donor_restricted",
      reimbursementType: "indirect",
      regionIds: ["region_preserved"],
      purposeVerbatim: "Original purpose",
      restrictionDescription: "Original restriction",
      notes: "Updated note",
      status: "committed",
    });
    expect(payments[0]).toMatchObject({
      id: paymentId,
      expectedDate: "2192-07-01",
      amount: "100.00",
      notes: "Old payment note",
    });
  });

  it("rejects a foreign plan row id with 400 and writes nothing", async () => {
    const sourceId = await seedOpportunity();
    const targetId = await seedOpportunity();
    const foreignAllocationId = nextId("foreign_allocation");
    await db.insert(schema.pledgeAllocations).values({
      id: foreignAllocationId,
      pledgeOrOpportunityId: sourceId,
      subAmount: "100.00",
      status: "working",
    });
    const result = await post(
      targetId,
      signedPledgeInput({
        allocations: [{ id: foreignAllocationId, subAmount: "100.00" }],
      }),
    );
    expect(result.status).toBe(400);
    expect(result.json).toMatchObject({ error: "plan_row_not_found" });
    expect(await planRows(targetId)).toEqual({ allocations: [], payments: [] });
  });

  it("rejects omitted existing plan rows with 409 and writes nothing", async () => {
    const id = await seedOpportunity();
    await db.insert(schema.pledgeAllocations).values({
      id: nextId("unlisted_allocation"),
      pledgeOrOpportunityId: id,
      subAmount: "100.00",
      status: "working",
    });
    await db.insert(schema.pledgeExpectedPayments).values({
      id: nextId("unlisted_payment"),
      pledgeOrOpportunityId: id,
      expectedDate: "2192-06-01",
      amount: "100.00",
    });
    const result = await post(id, signedPledgeInput());
    expect(result.status).toBe(409);
    expect(result.json).toMatchObject({
      error: "unlisted_existing_plan_rows",
    });
    const { allocations, payments } = await planRows(id);
    expect(allocations).toHaveLength(1);
    expect(payments).toHaveLength(1);
    const [row] = await db
      .select()
      .from(schema.opportunitiesAndPledges)
      .where(drizzle.eq(schema.opportunitiesAndPledges.id, id));
    expect(row).toMatchObject({
      commitmentPath: null,
      grantLetterUrl: null,
    });
  });
});
