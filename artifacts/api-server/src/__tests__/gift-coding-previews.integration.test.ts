import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";

const RAW_DB_URL = process.env.DATABASE_URL;
const HAS_DB = !!RAW_DB_URL && !/test:test@localhost:5432\/test/.test(RAW_DB_URL);
const RUN = `coding_previews_${Date.now()}`;
const id = (name: string) => `${RUN}_${name}`;

type Db = typeof import("@workspace/db");
let database: Db;
let schema: typeof import("@workspace/db/schema");
let coding: typeof import("../lib/revenueCoding");

const giftIds = ["org", "person", "plain", "empty"].map((name) => id(`gift_${name}`));
const allocationIds = ["org_a", "org_b", "person_a", "plain_a"].map((name) => id(`alloc_${name}`));

describe.skipIf(!HAS_DB)("gift allocation coding previews", () => {
  beforeAll(async () => {
    database = await import("@workspace/db");
    schema = await import("@workspace/db/schema");
    coding = await import("../lib/revenueCoding");
    const { db } = database;
    await db.insert(schema.users).values({ id: id("user"), clerkId: id("clerk"), email: `${RUN}@example.test`, role: "finance" });
    await db.insert(schema.organizations).values({ id: id("org"), name: "Example Funder", entityType: "family_foundation" });
    await db.insert(schema.people).values({ id: id("person"), firstName: "Sample", lastName: "Donor" });
    await db.insert(schema.regions).values({ id: id("region"), name: id("region"), displayPath: id("region"), type: "state", stateAbbreviation: "MN" });
    await db.insert(schema.fundableProjects).values({ id: id("project"), name: id("project"), locationCode: "Foundation- General" });
    await db.insert(schema.opportunitiesAndPledges).values({
      id: id("opp"), name: "Example grant", organizationId: id("org"), grantLetterUrl: "https://example.test/letter",
    });
    await db.insert(schema.tasks).values({
      id: id("task"), title: "Example report", kind: "reporting_deadline", dueDate: "2099-01-31",
      assigneeUserId: id("user"), createdByUserId: id("user"), opportunityIds: [id("opp")],
    });
    const gift = { amount: "100.00", dateReceived: "2099-01-01", loanOrGrant: "grant" as const };
    await db.insert(schema.giftsAndPayments).values([
      { ...gift, id: giftIds[0]!, name: "A", organizationId: id("org"), opportunityId: id("opp") },
      { ...gift, id: giftIds[1]!, name: "B", individualGiverPersonId: id("person") },
      { ...gift, id: giftIds[2]!, name: "C", organizationId: id("org") },
      { ...gift, id: giftIds[3]!, name: "D", organizationId: id("org") },
    ]);
    await db.insert(schema.giftAllocations).values([
      { id: allocationIds[0]!, giftId: giftIds[0]!, subAmount: "60.00", regionIds: [id("region")], regionalRestrictionType: "donor_restricted", purposeVerbatim: "For schools in one state" },
      { id: allocationIds[1]!, giftId: giftIds[0]!, subAmount: "40.00", fundableProjectId: id("project"), otherRestrictionType: "donor_restricted" },
      { id: allocationIds[2]!, giftId: giftIds[1]!, subAmount: "100.00" },
      { id: allocationIds[3]!, giftId: giftIds[2]!, subAmount: "100.00" },
    ]);
  }, 60_000);

  afterAll(async () => {
    const { db } = database;
    await db.delete(schema.giftAllocations).where(inArray(schema.giftAllocations.id, allocationIds));
    await db.delete(schema.giftsAndPayments).where(inArray(schema.giftsAndPayments.id, giftIds));
    await db.delete(schema.tasks).where(eq(schema.tasks.id, id("task")));
    await db.delete(schema.opportunitiesAndPledges).where(eq(schema.opportunitiesAndPledges.id, id("opp")));
    await db.delete(schema.fundableProjects).where(eq(schema.fundableProjects.id, id("project")));
    await db.delete(schema.regions).where(eq(schema.regions.id, id("region")));
    await db.delete(schema.people).where(eq(schema.people.id, id("person")));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, id("org")));
    await db.delete(schema.users).where(eq(schema.users.id, id("user")));
  }, 60_000);

  it("matches the single-allocation preview for every allocation", async () => {
    const previews = await coding.giftAllocationCodingPreviews(giftIds);
    expect([...previews.keys()].sort()).toEqual([...allocationIds].sort());
    for (const allocationId of allocationIds) {
      expect(previews.get(allocationId)?.coding).toEqual(await coding.giftAllocationCodingPreview(allocationId));
    }
    // The fixture must exercise the looked-up inputs, not only the defaults.
    const results = allocationIds.map((allocationId) => JSON.stringify(previews.get(allocationId)?.coding));
    expect(new Set(results).size).toBe(4);
    expect(await coding.giftAllocationCodingPreviews([])).toEqual(new Map());
  });

  it("uses the same number of queries however many allocations there are", async () => {
    const query = vi.spyOn(database.pool, "query");
    try {
      await coding.giftAllocationCodingPreviews([giftIds[0]!]);
      const forOneGift = query.mock.calls.length;
      query.mockClear();
      await coding.giftAllocationCodingPreviews(giftIds);
      expect(forOneGift).toBeGreaterThan(0);
      expect(query.mock.calls.length).toBe(forOneGift);
    } finally {
      query.mockRestore();
    }
  });
});
