import { addMonths, format, parseISO } from "date-fns";
import type { FiscalYearReportRow } from "@workspace/api-client-react";

export type FunderMonthColumn = { key: string; label: string };
export type FunderMonthRow = {
  key: string;
  name: string;
  /** Any of the funder's report rows, for its donor link. */
  donor: FiscalYearReportRow;
  cells: Record<string, number>;
  total: number;
};
export type FunderMonths = {
  columns: FunderMonthColumn[];
  rows: FunderMonthRow[];
  totals: Record<string, number>;
  total: number;
};

const BEFORE = "before";
const AFTER = "after";
const UNDATED = "undated";

export function donorName(row: FiscalYearReportRow): string {
  return (
    row.organizationName ??
    row.householdName ??
    row.individualGiverPersonName ??
    row.organizationId ??
    row.householdId ??
    row.individualGiverPersonId ??
    "No donor"
  );
}

/**
 * Pivot the report's rows into one row per funder and one column per month of
 * the reported span (one fiscal year, or two in a row). The server decides which month money belongs to; money
 * dated outside the span, or not dated, gets its own column (only when there
 * is some) so the table still adds up to the rest of the page.
 */
export function buildFunderMonths(
  reportRows: readonly FiscalYearReportRow[],
  fiscalYear: { startDate: string; endDate: string },
  weighted: boolean,
): FunderMonths {
  const start = parseISO(fiscalYear.startDate);
  const months: FunderMonthColumn[] = [];
  const endKey = fiscalYear.endDate.slice(0, 7);
  for (let i = 0; ; i += 1) {
    const date = addMonths(start, i);
    const key = format(date, "yyyy-MM");
    if (key > endKey) break;
    months.push({ key, label: format(date, "MMM yyyy") });
  }
  const first = months[0]!;
  const last = months[months.length - 1]!;

  const byFunder = new Map<string, FunderMonthRow>();
  const totals: Record<string, number> = {};
  let total = 0;
  for (const row of reportRows) {
    const key = row.organizationId
      ? `organization:${row.organizationId}`
      : row.householdId
        ? `household:${row.householdId}`
        : `person:${row.individualGiverPersonId ?? "none"}`;
    for (const part of row.monthAmounts) {
      const amount = Number(weighted ? part.weightedAmount : part.amount);
      if (!amount) continue;
      const column =
        part.month == null
          ? UNDATED
          : part.month < first.key
            ? BEFORE
            : part.month > last.key
              ? AFTER
              : part.month;
      let funder = byFunder.get(key);
      if (!funder) {
        funder = { key, name: donorName(row), donor: row, cells: {}, total: 0 };
        byFunder.set(key, funder);
      }
      funder.cells[column] = (funder.cells[column] ?? 0) + amount;
      funder.total += amount;
      totals[column] = (totals[column] ?? 0) + amount;
      total += amount;
    }
  }
  const columns = [
    { key: BEFORE, label: `Before ${first.label}` },
    ...months,
    { key: AFTER, label: `After ${last.label}` },
    { key: UNDATED, label: "No date" },
  ].filter(
    (column) =>
      totals[column.key] != null ||
      ![BEFORE, AFTER, UNDATED].includes(column.key),
  );
  return { columns, rows: [...byFunder.values()], totals, total };
}

/** The table as CSV rows, in the order the funders are given. */
export function funderMonthsCsv(
  { columns, totals, total }: FunderMonths,
  rows: readonly FunderMonthRow[],
): Array<Array<string | number>> {
  const cents = (value: number | undefined) =>
    value ? Math.round(value * 100) / 100 : "";
  return [
    ["Funder", ...columns.map((column) => column.label), "Total"],
    ...rows.map((row) => [
      row.name,
      ...columns.map((column) => cents(row.cells[column.key])),
      cents(row.total),
    ]),
    [
      "Total",
      ...columns.map((column) => cents(totals[column.key])),
      cents(total),
    ],
  ];
}
