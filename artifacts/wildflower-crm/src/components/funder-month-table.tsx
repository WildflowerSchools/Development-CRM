import { useMemo, useState } from "react";
import { Download } from "lucide-react";
import type { FiscalYearReportRow } from "@workspace/api-client-react";
import { DonorCell } from "@/components/donor-cell";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { SkeletonRows } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { downloadCsv } from "@/lib/csv";
import { formatCurrency } from "@/lib/format";
import { buildFunderMonths, funderMonthsCsv } from "@/lib/funder-months";
import { SortableTH, sortRows, useTableState } from "@/lib/table-helpers";

const cell = (value: number | undefined) =>
  value ? formatCurrency(value) : "—";

/** Received money, unpaid pledges and open opportunities, funder by month. */
export function FunderMonthTable({
  rows,
  fiscalYear,
  period,
  exportName,
  isLoading,
}: {
  rows: FiscalYearReportRow[];
  /** The dates the month columns cover: one fiscal year, or two in a row. */
  fiscalYear: { startDate: string; endDate: string } | undefined;
  /** How the empty state names those dates, e.g. "this fiscal year". */
  period: string;
  exportName: string;
  isLoading: boolean;
}) {
  const [mode, setMode] = useState<"weighted" | "unweighted">("weighted");
  const ts = useTableState("fy-report-funder-months", {
    key: "total",
    dir: "desc",
  });
  const table = useMemo(
    () =>
      fiscalYear
        ? buildFunderMonths(rows, fiscalYear, mode === "weighted")
        : null,
    [rows, fiscalYear, mode],
  );
  const columns = table?.columns ?? [];
  const sortedRows = useMemo(
    () =>
      sortRows(
        table?.rows ?? [],
        {
          funder: (r) => r.name.toLowerCase(),
          total: (r) => r.total,
          ...Object.fromEntries(
            (table?.columns ?? []).map((c) => [
              c.key,
              (r: { cells: Record<string, number> }) => r.cells[c.key] ?? null,
            ]),
          ),
        },
        ts.sort,
      ),
    [table, ts.sort],
  );
  const empty = !isLoading && sortedRows.length === 0;

  return (
    <div className="space-y-2" data-testid="report-funder-months">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-serif font-semibold text-foreground">
            Funders by month
          </h2>
          <p className="max-w-3xl text-xs text-muted-foreground">
            Received money by date received, unpaid pledges by expected payment
            date, and open opportunities by expected payment date or, without
            one, projected close. Includes payments due or overdue on pledges
            credited to other fiscal years, so it can exceed the goal
            projection.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Select
            value={mode}
            onValueChange={(value) => setMode(value as typeof mode)}
          >
            <SelectTrigger
              className="w-36"
              aria-label="Amounts shown"
              data-testid="select-funder-months-mode"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="weighted">Weighted</SelectItem>
              <SelectItem value="unweighted">Unweighted</SelectItem>
            </SelectContent>
          </Select>
          <Button
            variant="outline"
            disabled={!table || isLoading || empty}
            data-testid="button-export-funder-months"
            onClick={() =>
              table &&
              downloadCsv(
                `${exportName}-funders-by-month-${mode}.csv`,
                funderMonthsCsv(table, sortedRows),
              )
            }
          >
            <Download className="mr-2 h-4 w-4" />
            Export CSV
          </Button>
        </div>
      </div>
      <div className="rounded-md border bg-card overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <SortableTH
                colKey="funder"
                className="sticky left-0 z-10 bg-card"
                {...ts}
              >
                Funder
              </SortableTH>
              {columns.map((c) => (
                <SortableTH
                  key={c.key}
                  colKey={c.key}
                  align="right"
                  className="whitespace-nowrap"
                  {...ts}
                >
                  {c.label}
                </SortableTH>
              ))}
              <SortableTH colKey="total" align="right" {...ts}>
                Total
              </SortableTH>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <SkeletonRows cols={columns.length + 2} />
            ) : empty ? (
              <TableRow>
                <TableCell
                  colSpan={columns.length + 2}
                  className="text-center h-24 text-muted-foreground"
                >
                  No money received, pledged or open in {period} + track.
                </TableCell>
              </TableRow>
            ) : (
              <>
                {sortedRows.map((r) => (
                  <TableRow key={r.key} data-testid={`row-funder-${r.key}`}>
                    <TableCell className="sticky left-0 z-10 min-w-48 bg-card">
                      <DonorCell {...r.donor} />
                    </TableCell>
                    {columns.map((c) => (
                      <TableCell
                        key={c.key}
                        className="text-right tabular-nums text-muted-foreground"
                      >
                        {cell(r.cells[c.key])}
                      </TableCell>
                    ))}
                    <TableCell className="text-right tabular-nums font-medium">
                      {cell(r.total)}
                    </TableCell>
                  </TableRow>
                ))}
                <TableRow
                  className="bg-muted/30 font-medium"
                  data-testid="row-funder-months-total"
                >
                  <TableCell className="sticky left-0 z-10 bg-muted">
                    Total
                  </TableCell>
                  {columns.map((c) => (
                    <TableCell key={c.key} className="text-right tabular-nums">
                      {cell(table?.totals[c.key])}
                    </TableCell>
                  ))}
                  <TableCell className="text-right tabular-nums">
                    {cell(table?.total)}
                  </TableCell>
                </TableRow>
              </>
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
