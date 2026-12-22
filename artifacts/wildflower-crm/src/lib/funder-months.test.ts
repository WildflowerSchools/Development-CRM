import { describe, expect, it } from "vitest";
import type { FiscalYearReportRow } from "@workspace/api-client-react";
import { toCsv } from "./csv";
import { buildFunderMonths, funderMonthsCsv } from "./funder-months";

const FY = { startDate: "2026-07-01", endDate: "2027-06-30" };
const row = (
  over: Partial<FiscalYearReportRow> & Pick<FiscalYearReportRow, "rowId">,
): FiscalYearReportRow => ({
  bucket: "open",
  amount: "0",
  intendedUse: null,
  otherRestrictions: [],
  monthAmounts: [],
  organizationId: "org-a",
  organizationName: "Example Fund A",
  ...over,
});
const rows = [
  row({
    rowId: "received:1",
    bucket: "received",
    monthAmounts: [{ month: "2026-08", amount: "100", weightedAmount: "100" }],
  }),
  row({
    rowId: "open:1",
    monthAmounts: [{ month: "2026-08", amount: "200", weightedAmount: "50" }],
  }),
  row({
    rowId: "open:2",
    organizationId: null,
    organizationName: null,
    householdId: "hh-b",
    householdName: "=Example, Household",
    monthAmounts: [
      { month: "2027-12", amount: "30", weightedAmount: "3" },
      { month: null, amount: "10", weightedAmount: "1" },
    ],
  }),
];

describe("funders by month", () => {
  it("adds each funder's buckets per month and reconciles to the total", () => {
    const table = buildFunderMonths(rows, FY, false);
    expect(table.columns).toHaveLength(14);
    expect(table.columns[0]!.label).toBe("Jul 2026");
    expect(table.columns.slice(-2).map((c) => c.label)).toEqual([
      "After Jun 2027",
      "No date",
    ]);
    expect(table.rows.map((r) => [r.name, r.total])).toEqual([
      ["Example Fund A", 300],
      ["=Example, Household", 40],
    ]);
    expect(table.total).toBe(340);
  });

  it("switches to weighted amounts, keeping received money whole", () => {
    const table = buildFunderMonths(rows, FY, true);
    expect(table.rows[0]!.cells["2026-08"]).toBe(150);
    expect(table.total).toBe(154);
  });

  it("leaves out the outside-year columns when they are empty", () => {
    expect(buildFunderMonths(rows.slice(0, 2), FY, true).columns).toHaveLength(12);
  });

  it("exports the rows shown, safely quoted", () => {
    const table = buildFunderMonths(rows, FY, false);
    const lines = toCsv(funderMonthsCsv(table, [...table.rows].reverse()))
      .trim()
      .split("\r\n");
    expect(lines).toHaveLength(4);
    expect(lines[1]).toMatch(/^"'=Example, Household",/);
    expect(lines[3]).toMatch(/^Total,,300,.*,340$/);
  });
});
