import { afterAll, beforeAll, describe, expect, it } from "vitest";

const RAW_DB_URL = process.env.DATABASE_URL;
const HAS_DB =
  !!RAW_DB_URL && !/test:test@localhost:5432\/test/.test(RAW_DB_URL);

const RUN = `undecided_${Date.now()}`;
const ORG_ID = `${RUN}_org`;
const ENTITY_ID = `${RUN}_entity`;
// Far-future years keep other suites' rows out of the totals.
const FY = "fy2093";
const NEXT_FY = "fy2094";

type Lib = typeof import("../lib/goalForecast");
type DbMod = typeof import("@workspace/db");
let lib: Lib;
let mod: DbMod;
let drizzle: typeof import("drizzle-orm");
const oppIds: string[] = [];

async function opportunity(
  label: string,
  values: Record<string, unknown>,
  allocation?: Record<string, unknown>,
) {
  const id = `${RUN}_${label}`;
  oppIds.push(id);
  await mod.db.insert(mod.opportunitiesAndPledges).values({
    id,
    name: label,
    organizationId: ORG_ID,
    status: "open",
    winProbability: "0.2000",
    ...values,
  });
  if (allocation)
    await mod.db.insert(mod.pledgeAllocations).values({
      id: `${id}_alloc`,
      pledgeOrOpportunityId: id,
      ...allocation,
    });
  return id;
}

const ours = (rows: Array<{ opportunityId: string | null }>) =>
  rows
    .flatMap((row) => row.opportunityId ?? [])
    .filter((id) => id.startsWith(RUN))
    .map((id) => id.slice(RUN.length + 1))
    .sort();

describe.skipIf(!HAS_DB)("open opportunities whose fund is not decided", () => {
  beforeAll(async () => {
    mod = await import("@workspace/db");
    drizzle = await import("drizzle-orm");
    lib = await import("../lib/goalForecast");
    await mod.db
      .insert(mod.organizations)
      .values({ id: ORG_ID, name: `${RUN} Org` });
    await mod.db
      .insert(mod.entities)
      .values({ id: ENTITY_ID, name: `${RUN} Entity` });
    await mod.db
      .insert(mod.fiscalYears)
      .values([
        { id: FY, label: "FY 2093", startDate: "2092-07-01", endDate: "2093-06-30" },
        { id: NEXT_FY, label: "FY 2094", startDate: "2093-07-01", endDate: "2094-06-30" },
      ])
      .onConflictDoNothing();

    // Last and first day of neighboring fiscal years.
    await opportunity("june", { askAmount: "1000.00", projectedCloseDate: "2093-06-30" });
    await opportunity("july", { askAmount: "500.00", projectedCloseDate: "2093-07-01" });
    await opportunity(
      "blank_line",
      { askAmount: "300.00", projectedCloseDate: "2093-01-15" },
      { subAmount: "300.00" },
    );
    // An entered fiscal year or fund always wins over the expected close.
    await opportunity(
      "year_entered",
      { askAmount: "200.00", projectedCloseDate: "2093-01-15" },
      { subAmount: "200.00", grantYear: NEXT_FY },
    );
    await opportunity(
      "fund_only",
      { askAmount: "70.00", projectedCloseDate: "2093-01-15" },
      { subAmount: "70.00", entityId: ENTITY_ID },
    );
    await opportunity(
      "decided",
      { askAmount: "400.00", projectedCloseDate: "2093-01-15" },
      { subAmount: "400.00", entityId: ENTITY_ID, grantYear: FY },
    );
    await opportunity("loan", {
      askAmount: "900.00",
      projectedCloseDate: "2093-01-15",
      loanOrGrant: "loan",
    });
    // None of these may count.
    await opportunity("no_ask", { projectedCloseDate: "2093-01-15" });
    await opportunity("no_date", { askAmount: "10.00" });
    await opportunity("lost", { askAmount: "10.00", projectedCloseDate: "2093-01-15", status: "lost" });
    await opportunity("pledge", { askAmount: "10.00", projectedCloseDate: "2093-01-15", status: "pledge" });
    await opportunity("archived", { askAmount: "10.00", projectedCloseDate: "2093-01-15", archivedAt: new Date() });
    await opportunity("reimbursement", {
      askAmount: "10.00",
      projectedCloseDate: "2093-01-15",
      disbursementModel: "cost_reimbursement",
    });
  }, 60_000);

  afterAll(async () => {
    const { db } = mod;
    await db
      .delete(mod.pledgeAllocations)
      .where(drizzle.inArray(mod.pledgeAllocations.pledgeOrOpportunityId, oppIds));
    await db
      .delete(mod.opportunitiesAndPledges)
      .where(drizzle.inArray(mod.opportunitiesAndPledges.id, oppIds));
    await db.delete(mod.fiscalYears).where(drizzle.inArray(mod.fiscalYears.id, [FY, NEXT_FY]));
    await db.delete(mod.entities).where(drizzle.eq(mod.entities.id, ENTITY_ID));
    await db.delete(mod.organizations).where(drizzle.eq(mod.organizations.id, ORG_ID));
  });

  it("counts them in the expected-close fiscal year when no fund is selected", async () => {
    const { metrics, openRows, committedRows } = await lib.getGoalForecast({ fiscalYearId: FY });
    expect(ours(openRows)).toEqual(["blank_line", "decided", "june", "loan"]);
    expect(ours(committedRows)).toEqual([]);
    expect(metrics.revenue).toMatchObject({
      openAsk: "1700",
      openWeighted: "340",
      openFundNotDecidedAsk: "1300",
      openFundNotDecidedWeighted: "260",
    });
    expect(metrics.loan_capital.openFundNotDecidedAsk).toBe("900");

    const next = await lib.getGoalForecast({ fiscalYearId: NEXT_FY });
    expect(ours(next.openRows)).toEqual(["july", "year_entered"]);
  });

  it("reports them beside, not inside, a selected fund's totals", async () => {
    const { metrics, openRows } = await lib.getGoalForecast({
      fiscalYearId: FY,
      entityIds: [ENTITY_ID],
    });
    expect(ours(openRows)).toEqual(["decided"]);
    expect(metrics.revenue).toMatchObject({
      openAsk: "400",
      weightedProjection: "80",
      openFundNotDecidedAsk: "1300",
      openFundNotDecidedWeighted: "260",
    });
  });

  it("gives the projections matrix an undecided cell that adds up with the funds", async () => {
    const matrix = await lib.getForecastMatrix({
      currentFiscalYearId: FY,
      nextFiscalYearId: NEXT_FY,
    });
    const undecided = matrix.cells.find(
      (cell) => cell.fiscalYearId === FY && cell.entityId === null,
    );
    expect(undecided?.forecast.metrics.revenue.openAsk).toBe("1300");
  });

  it("explains counted money as undecided and still flags what is missing", async () => {
    const byId = new Map(
      (await lib.getForecastDiagnostics()).map((d) => [
        d.opportunityId.slice(RUN.length + 1),
        d.reasons,
      ]),
    );
    expect(byId.get("june")).toEqual(["fund_not_decided"]);
    expect(byId.get("blank_line")).toEqual(["fund_not_decided"]);
    expect(byId.get("no_ask")).toEqual(["no_allocations"]);
    expect(byId.get("no_date")).toEqual(["no_allocations"]);
    expect(byId.get("fund_only")).toEqual(["missing_fiscal_year"]);
  });
});
