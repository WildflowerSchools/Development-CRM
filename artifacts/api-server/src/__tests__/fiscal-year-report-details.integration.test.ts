import { afterAll, beforeAll, describe, expect, it } from "vitest";

const RAW_DB_URL = process.env.DATABASE_URL;
const HAS_DB =
  !!RAW_DB_URL && !/test:test@localhost:5432\/test/.test(RAW_DB_URL);

const RUN = `fydetail_${Date.now()}`;
const FY_ID = "fy2096";
const NEXT_FY_ID = "fy2097";
const id = (name: string) => `${RUN}_${name}`;

describe.skipIf(!HAS_DB)("FY report row details", () => {
  let dbm: typeof import("@workspace/db");
  let forecast: typeof import("../lib/goalForecast");
  let details: typeof import("../lib/fiscalYearReportDetails");
  let eq: (typeof import("drizzle-orm"))["eq"];
  let createdFys: string[] = [];

  beforeAll(async () => {
    dbm = await import("@workspace/db");
    forecast = await import("../lib/goalForecast");
    details = await import("../lib/fiscalYearReportDetails");
    ({ eq } = await import("drizzle-orm"));
    const { db } = dbm;
    createdFys = (
      await db
        .insert(dbm.fiscalYears)
        .values([
          {
            id: FY_ID,
            label: "FY 2096",
            startDate: "2095-07-01",
            endDate: "2096-06-30",
          },
          {
            id: NEXT_FY_ID,
            label: "FY 2097",
            startDate: "2096-07-01",
            endDate: "2097-06-30",
          },
        ])
        .onConflictDoNothing()
        .returning({ id: dbm.fiscalYears.id })
    ).map((row) => row.id);
    await db.insert(dbm.organizations).values({ id: id("org"), name: "Example Fund" });
    await db.insert(dbm.entities).values({ id: id("entity"), name: "Example Entity" });
    await db.insert(dbm.regions).values({
      id: id("region"),
      name: "Example Region",
      displayPath: "Example Region",
    });
    await db.insert(dbm.opportunitiesAndPledges).values([
      {
        id: id("pledge"),
        name: "Example pledge",
        organizationId: id("org"),
        status: "pledge",
        stage: "written_commitment",
        winProbability: "0.9000",
        loanOrGrant: "grant",
      },
      {
        id: id("open"),
        name: "Example open",
        organizationId: id("org"),
        status: "open",
        stage: "in_conversation",
        winProbability: "0.5000",
        projectedCloseDate: "2096-02-15",
        loanOrGrant: "grant",
      },
    ]);
    await db.insert(dbm.pledgeAllocations).values([
      {
        id: id("pa1"),
        pledgeOrOpportunityId: id("pledge"),
        subAmount: "60.00",
        grantYear: FY_ID,
        entityId: id("entity"),
        intendedUsage: "gen_ops",
      },
      {
        id: id("pa2"),
        pledgeOrOpportunityId: id("pledge"),
        subAmount: "40.00",
        grantYear: FY_ID,
        entityId: id("entity"),
        intendedUsage: "growth",
        regionIds: [id("region")],
        regionalRestrictionType: "donor_restricted",
        notes: "Example note",
      },
      {
        id: id("pa3"),
        pledgeOrOpportunityId: id("open"),
        subAmount: "80.00",
        grantYear: FY_ID,
        entityId: id("entity"),
        intendedUsage: "school_startup",
      },
    ]);
    await db.insert(dbm.pledgeExpectedPayments).values([
      { id: id("ep1"), pledgeOrOpportunityId: id("pledge"), expectedDate: "2095-10-01", amount: "30.00" },
      { id: id("ep2"), pledgeOrOpportunityId: id("pledge"), expectedDate: "2096-04-01", amount: "50.00" },
    ]);
  });

  afterAll(async () => {
    if (!dbm) return;
    const { db } = dbm;
    for (const opp of [id("pledge"), id("open")]) {
      await db.delete(dbm.pledgeExpectedPayments).where(eq(dbm.pledgeExpectedPayments.pledgeOrOpportunityId, opp));
      await db.delete(dbm.pledgeAllocations).where(eq(dbm.pledgeAllocations.pledgeOrOpportunityId, opp));
      await db.delete(dbm.opportunitiesAndPledges).where(eq(dbm.opportunitiesAndPledges.id, opp));
    }
    await db.delete(dbm.regions).where(eq(dbm.regions.id, id("region")));
    await db.delete(dbm.entities).where(eq(dbm.entities.id, id("entity")));
    await db.delete(dbm.organizations).where(eq(dbm.organizations.id, id("org")));
    for (const fy of createdFys)
      await db.delete(dbm.fiscalYears).where(eq(dbm.fiscalYears.id, fy));
  });

  it("labels rows and places money by payment plan, then projected close", async () => {
    const report = await forecast.getGoalForecast({
      fiscalYearId: FY_ID,
      entityIds: [id("entity")],
    });
    const found = await details.fiscalYearReportDetails(
      [...report.receivedRows, ...report.committedRows, ...report.openRows],
      { category: "revenue", startDate: "2095-07-01", endDate: "2096-06-30" },
    );
    expect(found.get(`committed:${id("pledge")}`)).toEqual({
      intendedUse:
        "Example Entity · General operating; Example Entity · Growth",
      otherRestrictions: [
        "Geography: Example Region (donor-restricted)",
        "Notes: Example note",
      ],
      monthAmounts: [
        { month: "2095-10", amount: "30", weightedAmount: "27" },
        { month: "2096-04", amount: "50", weightedAmount: "45" },
        { month: null, amount: "20", weightedAmount: "18" },
      ],
    });
    expect(found.get(`open:${id("pa3")}`)).toEqual({
      intendedUse: "Example Entity · School startup",
      otherRestrictions: [],
      monthAmounts: [{ month: "2096-02", amount: "80", weightedAmount: "40" }],
    });
  });

  it("shares one payment plan between the years of a two-year report", async () => {
    const { db } = dbm;
    await db.insert(dbm.pledgeAllocations).values({
      id: id("pa4"),
      pledgeOrOpportunityId: id("pledge"),
      subAmount: "100.00",
      grantYear: NEXT_FY_ID,
      entityId: id("entity"),
    });
    await db.insert(dbm.pledgeExpectedPayments).values({
      id: id("ep3"),
      pledgeOrOpportunityId: id("pledge"),
      expectedDate: "2097-05-01",
      amount: "120.00",
    });
    const rows = (
      await Promise.all(
        [FY_ID, NEXT_FY_ID].map(async (fiscalYearId) =>
          (
            await forecast.getGoalForecast({
              fiscalYearId,
              entityIds: [id("entity")],
            })
          ).committedRows.map((row) => ({
            ...row,
            rowId: `${row.rowId}:${fiscalYearId}`,
          })),
        ),
      )
    ).flat();
    expect(rows).toHaveLength(2);
    const found = await details.fiscalYearReportDetails(rows, {
      category: "revenue",
      startDate: "2095-07-01",
      endDate: "2097-06-30",
    });
    const byMonth: Record<string, number> = {};
    for (const row of rows)
      for (const part of found.get(row.rowId)!.monthAmounts)
        byMonth[String(part.month)] =
          (byMonth[String(part.month)] ?? 0) + Number(part.amount);
    expect(byMonth).toEqual({ "2095-10": 30, "2096-04": 50, "2097-05": 120 });
  });

  it("finds money due on a pledge credited to an earlier year", async () => {
    // Runs after the two-year test: FY 2096 and FY 2097 are each owed 100.
    const { committedRows } = await forecast.getGoalForecast({
      fiscalYearId: NEXT_FY_ID,
      entityIds: [id("entity")],
    });
    const due = await details.otherYearPledgesDue(committedRows, {
      category: "revenue",
      startDate: "2096-07-01",
      endDate: "2097-06-30",
      arrivals: await forecast.getFundingArrivalsByMonth("revenue"),
      fiscalYearIds: [NEXT_FY_ID],
      entityIds: [id("entity")],
      viewer: undefined,
    });
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({
      rowId: `committed:${id("pledge")}:${FY_ID}`,
      fiscalYearId: FY_ID,
      amount: "100",
      weightedAmount: "90",
      monthAmounts: [
        { month: "2095-10", amount: "30", weightedAmount: "27" },
        { month: "2096-04", amount: "50", weightedAmount: "45" },
        { month: "2097-05", amount: "20", weightedAmount: "18" },
      ],
    });
  });
});
