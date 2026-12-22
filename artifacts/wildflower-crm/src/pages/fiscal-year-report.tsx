import { FundNotDecidedNote } from "@/components/fund-not-decided-note";
import { useEffect, useMemo, useState } from "react";
import { format, parseISO } from "date-fns";
import { Link, useParams, useSearch, useLocation } from "wouter";
import { useTableState, sortRows, SortableTH } from "@/lib/table-helpers";
import {
  useGetFiscalYearReport,
  useListFiscalYears,
  getGetFiscalYearReportQueryKey,
  getListFiscalYearsQueryKey,
  type FiscalYearReportRow,
  type FiscalYearReportYear,
  type FundraisingCategory,
} from "@workspace/api-client-react";
import {
  formatCurrency,
  formatDateShort,
  formatEnum,
  currentFiscalYearSlug,
} from "@/lib/format";
import { partitionFiscalYears } from "@/lib/dropdownVisibility";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { SkeletonRows } from "@/components/ui/skeleton";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { DonorCell } from "@/components/donor-cell";
import { FunderMonthTable } from "@/components/funder-month-table";
import { EVIDENCE_LEVEL_LABEL, EVIDENCE_LEVELS } from "@/lib/commitment-evidence";
import { useEntityFilter } from "@/lib/entity-filter-context";

const CATEGORY_LABELS: Record<FundraisingCategory, string> = {
  revenue: "Grants / Revenue",
  loan_capital: "Loans / Loan Capital",
};

const CATEGORY_OPTIONS: { value: FundraisingCategory; label: string }[] = [
  { value: "revenue", label: "Grants" },
  { value: "loan_capital", label: "Loans" },
];

function parseCategory(s: string | null): FundraisingCategory {
  if (s === "revenue" || s === "loan_capital") return s;
  return "revenue";
}

function fmt(s: string | null | undefined): string {
  if (s === null || s === undefined || s === "") return "—";
  return formatCurrency(s);
}

function pct(s: string | null | undefined): string {
  if (s === null || s === undefined || s === "") return "—";
  const n = Number(s);
  if (!Number.isFinite(n)) return "—";
  return `${Math.round(n * 100)}%`;
}

function fmtDate(s: string | null | undefined): string {
  return formatDateShort(s);
}

// Wildflower fiscal year: July 1 – June 30, labelled by the END year, in
// America/Chicago (mirrors the server's computeCurrentFiscalYear). Used to
// resolve the `current` URL alias to a concrete `fy<endYear>` slug. The
// actual FY decision lives in the shared helper (lib/format).

export default function FiscalYearReport() {
  const params = useParams<{ fyId: string }>();
  const fyId = params.fyId;
  const [, navigate] = useLocation();
  const search = useSearch();
  const sp = new URLSearchParams(search);
  const category = parseCategory(sp.get("category"));
  // `years=2` adds the following fiscal year, for forecasting over 24 months.
  const twoYears = sp.get("years") === "2";

  // The nav links to `/fiscal-year-report/current`; resolve that alias to a
  // concrete `fy<endYear>` slug so the URL is shareable and the query has a
  // real FY id. Done in an effect (redirect) rather than inline so the slug
  // shows in the address bar.
  const isAlias = fyId === "current";
  useEffect(() => {
    if (isAlias) {
      const next = new URLSearchParams(search);
      next.set("category", category);
      navigate(
        `/fiscal-year-report/${currentFiscalYearSlug()}?${next.toString()}`,
        { replace: true },
      );
    }
  }, [isAlias, search, category, navigate]);

  // Entity scope is sourced from the global header filter — the exact same
  // source the dashboard bar uses — so this report reconciles to the bar for
  // any number of selected entities (none = all entities).
  const { selected: selectedEntityIds } = useEntityFilter();
  const entityIds =
    selectedEntityIds.length > 0 ? selectedEntityIds : undefined;

  const reportParams = useMemo(
    () => ({
      category,
      ...(entityIds ? { entityIds } : {}),
      ...(twoYears ? { years: 2 } : {}),
    }),
    [category, entityIds, twoYears],
  );
  const reportQ = useGetFiscalYearReport(fyId, reportParams, {
    query: {
      queryKey: getGetFiscalYearReportQueryKey(fyId, reportParams),
      enabled: Boolean(fyId) && !isAlias,
      // A transient auth/DB hiccup (surfaced as a 5xx) should self-recover
      // rather than break the page. Retry server/network failures a few times
      // with backoff, but never retry a 4xx — those won't fix themselves.
      retry: (failureCount, error) => {
        const status = (error as { status?: number } | null | undefined)
          ?.status;
        if (status != null && status >= 400 && status < 500) return false;
        return failureCount < 3;
      },
      retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 8000),
    },
  });
  const fyListQ = useListFiscalYears(undefined, {
    query: { queryKey: getListFiscalYearsQueryKey(), staleTime: 5 * 60_000 },
  });

  const data = reportQ.data;
  const rows = data?.rows ?? [];
  const totals = data?.totals;
  // Cash due in these months on pledges credited to other fiscal years. The
  // server keeps it out of the goal totals, so it is shown separately.
  const otherYearRows = data?.otherYearPledges ?? [];
  const cashRows = useMemo(
    () => [...(data?.rows ?? []), ...(data?.otherYearPledges ?? [])],
    [data],
  );

  const receivedRows = useMemo(
    () => rows.filter((r) => r.bucket === "received"),
    [rows],
  );
  const committedRows = useMemo(
    () => rows.filter((r) => r.bucket === "committed"),
    [rows],
  );
  const openRows = useMemo(
    () => rows.filter((r) => r.bucket === "open"),
    [rows],
  );

  const fyOptions = useMemo(() => {
    const list = (fyListQ.data ?? []).map((f) => ({
      id: f.id,
      label: f.label,
    }));
    list.sort((a, b) => b.id.localeCompare(a.id));
    return list;
  }, [fyListQ.data]);

  const { recent: recentFyOptions, older: olderFyOptions } = useMemo(
    () => partitionFiscalYears(fyOptions),
    [fyOptions],
  );
  const fyHidden = olderFyOptions.some((f) => f.id === fyId);
  const [showAllFy, setShowAllFy] = useState(false);
  const effectiveShowAllFy = showAllFy || fyHidden;
  const visibleFyOptions = effectiveShowAllFy
    ? [...recentFyOptions, ...olderFyOptions]
    : recentFyOptions;

  const setFy = (newFyId: string) => {
    if (newFyId === fyId) return;
    const next = new URLSearchParams(search);
    next.set("category", category);
    navigate(`/fiscal-year-report/${newFyId}?${next.toString()}`);
  };
  const setCategory = (c: FundraisingCategory) => {
    if (c === category) return;
    const next = new URLSearchParams(search);
    next.set("category", c);
    navigate(`/fiscal-year-report/${fyId}?${next.toString()}`, {
      replace: true,
    });
  };

  const setTwoYears = (value: boolean) => {
    if (value === twoYears) return;
    const next = new URLSearchParams(search);
    next.set("category", category);
    if (value) next.set("years", "2");
    else next.delete("years");
    navigate(`/fiscal-year-report/${fyId}?${next.toString()}`, {
      replace: true,
    });
  };

  const fyLabel = data?.fiscalYear.label ?? fyId;
  const years = data?.years ?? [];
  // The whole reported span, which is 24 months when two years are shown.
  const span = useMemo(
    () =>
      data?.years.length
        ? {
            startDate: data.years[0]!.fiscalYear.startDate,
            endDate: data.years[data.years.length - 1]!.fiscalYear.endDate,
          }
        : undefined,
    [data?.years],
  );
  const period = twoYears ? "these fiscal years" : "this fiscal year";

  // A hard error with no data to fall back on: show a calm, retryable state
  // instead of a red "HTTP 500" banner layered over misleading $0 tiles.
  // While a retry is in flight we keep the loading affordances rather than the
  // error card so the page doesn't flash between states.
  const showError = reportQ.isError && !reportQ.isFetching && !data;

  const entityScopeNote =
    selectedEntityIds.length === 0
      ? "all entities"
      : selectedEntityIds.length === 1
        ? "1 entity"
        : `${selectedEntityIds.length} entities`;

  return (
    <div className="space-y-6">
      <div>
        <div className="text-xs text-muted-foreground">
          <Link href="/dashboard" className="hover:underline">
            Dashboard
          </Link>
          <span className="mx-1">/</span>
          <span>FY report</span>
        </div>
        <h1 className="text-3xl font-serif font-bold text-foreground mt-1">
          {twoYears && years.length > 1
            ? years.map((y) => y.fiscalYear.label).join(" + ")
            : fyLabel}{" "}
          · {CATEGORY_LABELS[category]}
        </h1>
        <p className="text-sm text-muted-foreground mt-1">
          Every record behind{" "}
          {twoYears
            ? "the progress-to-goal calculations for these two fiscal years"
            : "this fiscal year's progress-to-goal calculation"}{" "}
          —
          received goal credit, unpaid pledges, and open opportunities. The
          projection is probability-weighted; face-value amounts are shown
          separately. Totals reconcile to the dashboard bar. Scoped to{" "}
          <span className="font-medium">{entityScopeNote}</span> (change in the
          header filter).
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-4">
        <div
          className="flex items-center gap-1"
          data-testid="report-category-toggle"
        >
          {CATEGORY_OPTIONS.map((c) => (
            <button
              key={c.value}
              type="button"
              data-testid={`report-category-${c.value}`}
              onClick={() => setCategory(c.value)}
              className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
                category === c.value
                  ? "bg-primary text-primary-foreground"
                  : "bg-muted text-muted-foreground hover:bg-muted/70"
              }`}
            >
              {c.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <label className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
            Fiscal year
          </label>
          <div className="flex flex-col items-start gap-0.5">
            <Select value={fyId} onValueChange={setFy}>
              <SelectTrigger className="w-40" data-testid="select-fy">
                <SelectValue placeholder={fyId} />
              </SelectTrigger>
              <SelectContent>
                {visibleFyOptions.map((f) => (
                  <SelectItem
                    key={f.id}
                    value={f.id}
                    data-testid={`select-fy-option-${f.id}`}
                  >
                    {f.label}
                  </SelectItem>
                ))}
                {!fyOptions.find((f) => f.id === fyId) && fyId ? (
                  <SelectItem value={fyId}>{fyLabel}</SelectItem>
                ) : null}
              </SelectContent>
            </Select>
            {olderFyOptions.length > 0 && !fyHidden ? (
              <button
                type="button"
                data-testid="select-fy-toggle"
                onClick={() => setShowAllFy((s) => !s)}
                className="text-[11px] text-muted-foreground hover:text-foreground underline-offset-2 hover:underline px-1"
              >
                {effectiveShowAllFy
                  ? "Show recent fiscal years only"
                  : `Show all fiscal years (+${olderFyOptions.length})`}
              </button>
            ) : null}
          </div>
        </div>

        <div
          className="flex items-center gap-1"
          role="group"
          aria-label="Years shown"
          data-testid="report-years-toggle"
        >
          {[
            { value: false, label: "1 year", testId: "report-years-1" },
            { value: true, label: "2 years", testId: "report-years-2" },
          ].map((o) => (
            <button
              key={o.testId}
              type="button"
              data-testid={o.testId}
              aria-pressed={twoYears === o.value}
              title={
                o.value
                  ? "The selected fiscal year plus the following one"
                  : "The selected fiscal year only"
              }
              onClick={() => setTwoYears(o.value)}
              className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
                twoYears === o.value
                  ? "bg-primary text-primary-foreground"
                  : "bg-muted text-muted-foreground hover:bg-muted/70"
              }`}
            >
              {o.label}
            </button>
          ))}
        </div>
      </div>

      {showError ? (
        <Card data-testid="report-error">
          <CardContent className="flex flex-col items-center gap-3 py-12 text-center">
            <p className="text-sm font-medium text-foreground">
              We couldn't load this report just now.
            </p>
            <p className="max-w-md text-sm text-muted-foreground">
              This is usually a brief connection hiccup — nothing is lost. Try
              again in a moment.
            </p>
            <button
              type="button"
              data-testid="report-retry"
              onClick={() => reportQ.refetch()}
              disabled={reportQ.isFetching}
              className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-60"
            >
              {reportQ.isFetching ? "Retrying…" : "Try again"}
            </button>
          </CardContent>
        </Card>
      ) : (
        <>
          {/* Reconciling header — mirrors the dashboard progress bar. */}
          {years.length > 1 ? (
            years.map((y) => (
              <ProgressCard
                filtered={selectedEntityIds.length > 0}
                key={y.fiscalYear.id}
                title={`${y.fiscalYear.label} progress to goal`}
                totals={y.totals}
                isLoading={reportQ.isLoading}
                testId={`report-summary-${y.fiscalYear.id}`}
              />
            ))
          ) : (
            <ProgressCard
                filtered={selectedEntityIds.length > 0}
              title="Progress to goal"
              totals={totals}
              isLoading={reportQ.isLoading}
              testId="report-summary"
            />
          )}

          <ReceivedTable
            rows={receivedRows}
            total={totals?.received ?? null}
            isLoading={reportQ.isLoading}
            showYear={twoYears}
            period={period}
          />
          <CommittedTable
            rows={committedRows}
            totalAmount={totals?.committed ?? null}
            totalWeighted={totals?.committedWeighted ?? null}
            isLoading={reportQ.isLoading}
            showYear={twoYears}
            period={period}
          />
          {otherYearRows.length > 0 ? (
            <CommittedTable
              rows={otherYearRows}
              totalAmount={data?.otherYearPledgesTotal.amount ?? null}
              totalWeighted={data?.otherYearPledgesTotal.weightedAmount ?? null}
              isLoading={false}
              showYear
              period={period}
              otherYears
            />
          ) : null}
          <OpenTable
            rows={openRows}
            totalAsk={totals?.openAsk ?? null}
            totalWeighted={totals?.openWeighted ?? null}
            isLoading={reportQ.isLoading}
            showYear={twoYears}
            period={period}
          />
          <FunderMonthTable
            rows={cashRows}
            fiscalYear={span}
            period={period}
            exportName={`${years.length > 1 ? years.map((y) => y.fiscalYear.id).join("-") : fyId}-${category === "loan_capital" ? "loans" : "grants"}`}
            isLoading={reportQ.isLoading}
          />
        </>
      )}
    </div>
  );
}

/** One fiscal year's progress to goal, as the dashboard bar shows it. */
function ProgressCard({
  title,
  totals,
  isLoading,
  filtered,
  testId,
}: {
  title: string;
  /** A fund filter is on, so undecided money is outside these totals. */
  filtered: boolean;
  totals: FiscalYearReportYear["totals"] | undefined;
  isLoading: boolean;
  testId: string;
}) {
  // The API owns all rollups. Keep the server's weighted projection and goal
  // gap intact rather than reconstructing either from row values in the UI.
  const projection = totals?.weightedProjection ?? null;
  const goalNum =
    totals?.goal != null && Number(totals.goal) > 0
      ? Number(totals.goal)
      : null;
  const projectionNum = projection == null ? null : Number(projection);
  const overGoal =
    goalNum != null && projectionNum != null && projectionNum > goalNum;
  return (
    <Card data-testid={testId}>
      <CardHeader className="pb-3">
        <div className="flex items-baseline justify-between gap-4">
          <CardTitle className="text-lg">{title}</CardTitle>
          <div className="text-sm text-right" data-testid={`${testId}-total`}>
            {isLoading ? (
              <span className="text-muted-foreground">…</span>
            ) : goalNum != null ? (
              <span>
                <span className="font-semibold text-foreground">
                  {fmt(projection)}
                </span>
                <span className="text-muted-foreground">
                  {" "}
                  weighted projection of {formatCurrency(goalNum)} goal
                </span>
                <span className="ml-2 font-medium text-foreground">
                  {Math.round(((projectionNum ?? 0) / goalNum) * 100)}%
                </span>
                {overGoal ? (
                  <span className="ml-1 text-emerald-600">
                    (+{formatCurrency(projectionNum! - goalNum)} over)
                  </span>
                ) : null}
              </span>
            ) : (
              <span className="text-muted-foreground">
                <span className="font-semibold text-foreground">
                  {fmt(projection)}
                </span>{" "}
                weighted projection · No goal set
              </span>
            )}
          </div>
        </div>
      </CardHeader>
      <CardContent>
        <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
          <SummaryTile
            label="Received goal credit"
            value={fmt(totals?.received)}
            testId="tile-received"
          />
          <SummaryTile
            label="Face-value unpaid pledges"
            value={fmt(totals?.committed)}
            testId="tile-committed-face"
          />
          <SummaryTile
            label="Probability-weighted unpaid pledges"
            value={fmt(totals?.committedWeighted)}
            testId="tile-committed"
          />
          <SummaryTile
            label="Face-value open opportunities"
            value={fmt(totals?.openAsk)}
            testId="tile-open-face"
          />
          <SummaryTile
            label="Weighted open opportunities"
            value={fmt(totals?.openWeighted)}
            testId="tile-open"
          />
          <SummaryTile
            label="Goal gap"
            value={fmt(totals?.goalGap)}
            testId="tile-goal-gap"
          />
          <SummaryTile
            label="Goal"
            value={fmt(totals?.goal)}
            testId="tile-goal"
          />
        </div>
        <div className="mt-3">
          <FundNotDecidedNote
            ask={totals?.openFundNotDecidedAsk}
            weighted={totals?.openFundNotDecidedWeighted}
            filtered={filtered}
            testId={`${testId}-fund-not-decided`}
          />
        </div>
      </CardContent>
    </Card>
  );
}

function SummaryTile({
  label,
  value,
  testId,
}: {
  label: string;
  value: string;
  testId: string;
}) {
  return (
    <Card data-testid={testId}>
      <CardHeader className="pb-2">
        <CardTitle className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
          {label}
        </CardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-2xl font-serif font-bold text-foreground">{value}</p>
      </CardContent>
    </Card>
  );
}

function BucketHeading({
  title,
  subtitle,
}: {
  title: string;
  subtitle: string;
}) {
  return (
    <div className="flex items-baseline gap-2">
      <h2 className="text-lg font-serif font-semibold text-foreground">
        {title}
      </h2>
      <span className="text-xs text-muted-foreground">{subtitle}</span>
    </div>
  );
}

/** Sort keys for the columns every bucket table shares, in one place. */
const scopeAccessors = {
  fiscalYear: (r: FiscalYearReportRow) => r.fiscalYearId,
  intendedUse: (r: FiscalYearReportRow) => r.intendedUse?.toLowerCase() ?? null,
  restrictions: (r: FiscalYearReportRow) =>
    r.otherRestrictions.join(" ").toLowerCase() || null,
  newExpense: (r: FiscalYearReportRow) =>
    r.newExpenseAmount != null ? Number(r.newExpenseAmount) : null,
};

/** First column of each bucket table, only when two years are shown. */
function YearHead(ts: ReturnType<typeof useTableState>) {
  return (
    <SortableTH colKey="fiscalYear" className="whitespace-nowrap" {...ts}>
      Fiscal year
    </SortableTH>
  );
}

function YearCell({ row }: { row: FiscalYearReportRow }) {
  return (
    <TableCell
      className="whitespace-nowrap"
      data-testid={`fiscal-year-${row.rowId}`}
    >
      {row.fiscalYearId ? `FY ${row.fiscalYearId.slice(2)}` : "Not set"}
    </TableCell>
  );
}

/** Last column of each bucket table: money for expenses not in the forecast. */
function NewExpenseHead(ts: ReturnType<typeof useTableState>) {
  return (
    <SortableTH colKey="newExpense" align="right" {...ts}>
      For new expenses
    </SortableTH>
  );
}

function NewExpenseCell({ row }: { row: FiscalYearReportRow }) {
  return (
    <TableCell
      className="text-right tabular-nums"
      data-testid={`new-expense-${row.rowId}`}
    >
      {fmt(row.newExpenseAmount)}
    </TableCell>
  );
}

/** Total of the noted amounts; a dash when nobody has noted any. */
function NewExpenseTotalCell({
  rows,
  testId,
}: {
  rows: FiscalYearReportRow[];
  testId: string;
}) {
  const noted = rows.flatMap((r) => r.newExpenseAmount ?? []);
  const cents = noted.reduce((sum, v) => sum + Math.round(Number(v) * 100), 0);
  return (
    <TableCell className="text-right tabular-nums" data-testid={testId}>
      {noted.length ? fmt((cents / 100).toFixed(2)) : "—"}
    </TableCell>
  );
}

function ScopeHeads(ts: ReturnType<typeof useTableState>) {
  return (
    <>
      <SortableTH colKey="intendedUse" {...ts}>
        Intended use
      </SortableTH>
      <SortableTH colKey="restrictions" {...ts}>
        Other restrictions
      </SortableTH>
    </>
  );
}

function ScopeCells({ row }: { row: FiscalYearReportRow }) {
  return (
    <>
      <TableCell data-testid={`intended-use-${row.rowId}`}>
        {row.intendedUse ?? "—"}
      </TableCell>
      <TableCell
        className="min-w-56 max-w-md whitespace-normal text-xs text-muted-foreground"
        data-testid={`restrictions-${row.rowId}`}
      >
        {row.otherRestrictions.length === 0
          ? "—"
          : row.otherRestrictions.map((line) => (
              <div key={line} className="line-clamp-3 break-words" title={line}>
                {line}
              </div>
            ))}
      </TableCell>
    </>
  );
}

function ReceivedTable({
  rows,
  total,
  isLoading,
  showYear,
  period,
}: {
  rows: FiscalYearReportRow[];
  total: string | null;
  isLoading: boolean;
  showYear: boolean;
  period: string;
}) {
  const ts = useTableState("fy-report-received", {
    key: "amount",
    dir: "desc",
  });
  const sortedRows = useMemo(
    () =>
      sortRows(
        rows,
        {
          dateReceived: (r) => r.dateReceived ?? null,
          // Sort the API's viewer-masked display name, not a separate donor lookup.
          donor: (r) =>
            (
              r.organizationName ??
              r.householdName ??
              r.individualGiverPersonName ??
              ""
            ).toLowerCase(),
          ...scopeAccessors,
          amount: (r) => (r.amount != null ? Number(r.amount) : null),
        },
        ts.sort,
      ),
    [rows, ts.sort],
  );
  return (
    <div className="space-y-2" data-testid="report-bucket-received">
      <BucketHeading
        title="Received goal credit"
        subtitle={`Cash in — gift allocations booked to ${period}.`}
      />
      <div className="rounded-md border bg-card overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              {showYear ? <YearHead {...ts} /> : null}
              <SortableTH colKey="dateReceived" {...ts}>
                Date received
              </SortableTH>
              <SortableTH colKey="donor" {...ts}>
                Donor
              </SortableTH>
              <ScopeHeads {...ts} />
              <SortableTH colKey="amount" align="right" {...ts}>
                Amount
              </SortableTH>
              <NewExpenseHead {...ts} />
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <SkeletonRows cols={showYear ? 7 : 6} />
            ) : sortedRows.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={showYear ? 7 : 6}
                  className="text-center h-24 text-muted-foreground"
                >
                  No gifts received in {period} + track.
                </TableCell>
              </TableRow>
            ) : (
              <>
                {sortedRows.map((r) => (
                  <TableRow key={r.rowId} data-testid={`row-${r.rowId}`}>
                    {showYear ? <YearCell row={r} /> : null}
                    <TableCell className="whitespace-nowrap">
                      <Link
                        href={`/gifts/${r.giftId}`}
                        className="hover:underline"
                      >
                        {fmtDate(r.dateReceived)}
                      </Link>
                    </TableCell>
                    <TableCell>
                      <DonorCell
                        organizationId={r.organizationId}
                        organizationName={r.organizationName}
                        organizationPriority={r.organizationPriority}
                        householdId={r.householdId}
                        householdName={r.householdName}
                        individualGiverPersonId={r.individualGiverPersonId}
                        individualGiverPersonName={r.individualGiverPersonName}
                        individualGiverPersonPriority={
                          r.individualGiverPersonPriority
                        }
                      />
                    </TableCell>
                    <ScopeCells row={r} />
                    <TableCell className="text-right tabular-nums font-medium">
                      {fmt(r.amount)}
                    </TableCell>
                    <NewExpenseCell row={r} />
                  </TableRow>
                ))}
                <TableRow className="bg-muted/30 font-medium">
                  <TableCell colSpan={showYear ? 5 : 4}>Total received goal credit</TableCell>
                  <TableCell
                    className="text-right tabular-nums"
                    data-testid="row-received-total"
                  >
                    {fmt(total)}
                  </TableCell>
                  <NewExpenseTotalCell rows={rows} testId="row-received-total-new-expense" />
                </TableRow>
              </>
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

/** "2026-05" as "May 2026". */
const monthLabel = (month: string) =>
  format(parseISO(`${month}-01`), "MMM yyyy");

function CommittedTable({
  rows,
  totalAmount,
  totalWeighted,
  isLoading,
  showYear,
  period,
  otherYears = false,
}: {
  rows: FiscalYearReportRow[];
  totalAmount: string | null;
  totalWeighted: string | null;
  isLoading: boolean;
  showYear: boolean;
  period: string;
  /** The rows are due in these months but credited to other fiscal years. */
  otherYears?: boolean;
}) {
  const ts = useTableState(
    otherYears ? "fy-report-other-year-pledges" : "fy-report-committed",
    {
      key: "amount",
      dir: "desc",
    },
  );
  const sortedRows = useMemo(
    () =>
      sortRows(
        rows,
        {
          donor: (r) =>
            (
              r.organizationName ??
              r.householdName ??
              r.individualGiverPersonName ??
              ""
            ).toLowerCase(),
          opportunity: (r) =>
            (r.opportunityName ?? r.opportunityId ?? "").toLowerCase(),
          ...scopeAccessors,
          due: (r) => r.monthAmounts[0]?.month ?? null,
          evidence: (r) =>
            r.commitmentEvidenceLevel
              ? EVIDENCE_LEVELS.indexOf(r.commitmentEvidenceLevel)
              : null,
          pledged: (r) =>
            r.pledgedAmount != null ? Number(r.pledgedAmount) : null,
          paid: (r) => (r.paidAmount != null ? Number(r.paidAmount) : null),
          winProb: (r) =>
            r.winProbability != null ? Number(r.winProbability) : null,
          amount: (r) => (r.amount != null ? Number(r.amount) : null),
          weighted: (r) =>
            r.weightedAmount != null ? Number(r.weightedAmount) : null,
        },
        ts.sort,
      ),
    [rows, ts.sort],
  );
  return (
    <div className="space-y-2" data-testid={otherYears ? "report-other-year-pledges" : "report-bucket-committed"}>
      <BucketHeading
        title={otherYears ? "Unpaid pledges from other fiscal years" : "Unpaid pledges"}
        subtitle={
          otherYears
            ? `Payments overdue or due by the end of ${period}, and earlier years' pledges with no payment date. Included in Funders by month but not in the goal totals.`
            : "Face value and probability-weighted remainder of commitments not yet fully paid (committed − paid in the same FY), with the evidence behind each."
        }
      />
      <div className="rounded-md border bg-card overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              {showYear ? <YearHead {...ts} /> : null}
              <SortableTH colKey="donor" {...ts}>
                Donor
              </SortableTH>
              <SortableTH colKey="opportunity" {...ts}>
                Opportunity
              </SortableTH>
              <ScopeHeads {...ts} />
              {otherYears ? (
                <SortableTH colKey="due" {...ts}>
                  Due
                </SortableTH>
              ) : null}
              <SortableTH colKey="evidence" {...ts}>
                Evidence
              </SortableTH>
              <SortableTH colKey="pledged" align="right" {...ts}>
                Pledged
              </SortableTH>
              <SortableTH colKey="paid" align="right" {...ts}>
                Paid
              </SortableTH>
              <SortableTH colKey="winProb" align="right" {...ts}>
                Win prob
              </SortableTH>
              <SortableTH colKey="amount" align="right" {...ts}>
                {otherYears ? "Amount due" : "Face-value unpaid pledge"}
              </SortableTH>
              <SortableTH colKey="weighted" align="right" {...ts}>
                {otherYears
                  ? "Probability-weighted amount due"
                  : "Probability-weighted unpaid pledge"}
              </SortableTH>
              <NewExpenseHead {...ts} />
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <SkeletonRows cols={showYear ? 12 : 11} />
            ) : sortedRows.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={showYear ? 12 : 11}
                  className="text-center h-24 text-muted-foreground"
                >
                  No committed pledges in {period} + track.
                </TableCell>
              </TableRow>
            ) : (
              <>
                {sortedRows.map((r) => (
                  <TableRow key={r.rowId} data-testid={`row-${r.rowId}`}>
                    {showYear ? <YearCell row={r} /> : null}
                    <TableCell>
                      <DonorCell
                        organizationId={r.organizationId}
                        organizationName={r.organizationName}
                        organizationPriority={r.organizationPriority}
                        householdId={r.householdId}
                        householdName={r.householdName}
                        individualGiverPersonId={r.individualGiverPersonId}
                        individualGiverPersonName={r.individualGiverPersonName}
                        individualGiverPersonPriority={
                          r.individualGiverPersonPriority
                        }
                      />
                    </TableCell>
                    <TableCell>
                      <Link
                        href={`/opportunities/${r.opportunityId}`}
                        className="hover:underline"
                      >
                        {r.opportunityName ?? r.opportunityId}
                      </Link>
                    </TableCell>
                    <ScopeCells row={r} />
                    {otherYears ? (
                      <TableCell
                        className="whitespace-nowrap"
                        data-testid={`due-${r.rowId}`}
                      >
                        {r.monthAmounts.map((part) => (
                          <div key={part.month ?? "undated"}>
                            {part.month ? monthLabel(part.month) : "No date"}
                          </div>
                        ))}
                      </TableCell>
                    ) : null}
                    <TableCell
                      className="text-muted-foreground"
                      data-testid={`evidence-${r.rowId}`}
                    >
                      {r.commitmentEvidenceLevel
                        ? EVIDENCE_LEVEL_LABEL[r.commitmentEvidenceLevel]
                        : "Not recorded"}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-muted-foreground">
                      {fmt(r.pledgedAmount)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-muted-foreground">
                      {fmt(r.paidAmount)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {pct(r.winProbability)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums font-medium">
                      {fmt(r.amount)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {fmt(r.weightedAmount)}
                    </TableCell>
                    <NewExpenseCell row={r} />
                  </TableRow>
                ))}
                <TableRow className="bg-muted/30 font-medium">
                  <TableCell colSpan={(showYear ? 9 : 8) + (otherYears ? 1 : 0)}>
                    {otherYears ? "Total due" : "Total unpaid pledges"}
                  </TableCell>
                  <TableCell
                    className="text-right tabular-nums"
                    data-testid={otherYears ? "row-other-year-total" : "row-committed-total"}
                  >
                    {fmt(totalAmount)}
                  </TableCell>
                  <TableCell
                    className="text-right tabular-nums"
                    data-testid={otherYears ? "row-other-year-total-weighted" : "row-committed-total-weighted"}
                  >
                    {fmt(totalWeighted)}
                  </TableCell>
                  <NewExpenseTotalCell rows={rows} testId={otherYears ? "row-other-year-total-new-expense" : "row-committed-total-new-expense"} />
                </TableRow>
              </>
            )}
          </TableBody>
        </Table>
      </div>
      {!isLoading && !otherYears && sortedRows.length > 0 ? (
        <EvidenceLevelSummary rows={rows} />
      ) : null}
    </div>
  );
}

/** Unpaid pledges split by the strength of the evidence behind them. */
function EvidenceLevelSummary({ rows }: { rows: FiscalYearReportRow[] }) {
  const cents = new Map<string, number>();
  for (const r of rows) {
    const key = r.commitmentEvidenceLevel ?? "not_recorded";
    cents.set(key, (cents.get(key) ?? 0) + Math.round(Number(r.amount ?? 0) * 100));
  }
  const parts = [
    ...EVIDENCE_LEVELS.slice().reverse().map((level) => ({
      key: level,
      label: EVIDENCE_LEVEL_LABEL[level],
    })),
    { key: "not_recorded", label: "Not recorded" },
  ];
  return (
    <div
      className="flex flex-wrap gap-x-6 gap-y-1 text-xs text-muted-foreground"
      data-testid="fy-committed-by-evidence"
    >
      <span>Unpaid pledges by evidence:</span>
      {parts.map((p) => (
        <span key={p.key}>
          {p.label}{" "}
          <span className="font-medium text-foreground tabular-nums">
            {fmt(((cents.get(p.key) ?? 0) / 100).toFixed(2))}
          </span>
        </span>
      ))}
    </div>
  );
}

/** Rolling = a set number of months from today; fixed = one calendar date. */
function closeType(r: FiscalYearReportRow): "Fixed" | "Rolling" | null {
  if (r.projectedCloseMonthsOut != null) return "Rolling";
  return r.projectedCloseDate ? "Fixed" : null;
}

function OpenTable({
  rows,
  totalAsk,
  totalWeighted,
  isLoading,
  showYear,
  period,
}: {
  rows: FiscalYearReportRow[];
  totalAsk: string | null;
  totalWeighted: string | null;
  isLoading: boolean;
  showYear: boolean;
  period: string;
}) {
  const ts = useTableState("fy-report-open", { key: "amount", dir: "desc" });
  const sortedRows = useMemo(
    () =>
      sortRows(
        rows,
        {
          projectedClose: (r) => r.projectedCloseDate ?? null,
          closeType: (r) => closeType(r),
          donor: (r) =>
            (
              r.organizationName ??
              r.householdName ??
              r.individualGiverPersonName ??
              ""
            ).toLowerCase(),
          opportunity: (r) =>
            (r.opportunityName ?? r.opportunityId ?? "").toLowerCase(),
          ...scopeAccessors,
          stage: (r) => r.opportunityStage ?? null,
          winProb: (r) =>
            r.winProbability != null ? Number(r.winProbability) : null,
          amount: (r) => (r.amount != null ? Number(r.amount) : null),
          weighted: (r) =>
            r.weightedAmount != null ? Number(r.weightedAmount) : null,
        },
        ts.sort,
      ),
    [rows, ts.sort],
  );
  return (
    <div className="space-y-2" data-testid="report-bucket-open">
      <BucketHeading
        title="Open opportunities"
        subtitle="Face-value open opportunities and probability-weighted open opportunities."
      />
      <div className="rounded-md border bg-card overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              {showYear ? <YearHead {...ts} /> : null}
              <SortableTH colKey="projectedClose" {...ts}>
                Projected close
              </SortableTH>
              <SortableTH colKey="closeType" {...ts}>
                Fixed or rolling
              </SortableTH>
              <SortableTH colKey="donor" {...ts}>
                Donor
              </SortableTH>
              <SortableTH colKey="opportunity" {...ts}>
                Opportunity
              </SortableTH>
              <ScopeHeads {...ts} />
              <SortableTH colKey="stage" {...ts}>
                Stage
              </SortableTH>
              <SortableTH colKey="winProb" align="right" {...ts}>
                Win prob
              </SortableTH>
              <SortableTH colKey="amount" align="right" {...ts}>
                Face-value open opportunity
              </SortableTH>
              <SortableTH colKey="weighted" align="right" {...ts}>
                Weighted open opportunity
              </SortableTH>
              <NewExpenseHead {...ts} />
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <SkeletonRows cols={showYear ? 12 : 11} />
            ) : sortedRows.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={showYear ? 12 : 11}
                  className="text-center h-24 text-muted-foreground"
                >
                  No open opportunities in {period} + track.
                </TableCell>
              </TableRow>
            ) : (
              <>
                {sortedRows.map((r) => (
                  <TableRow key={r.rowId} data-testid={`row-${r.rowId}`}>
                    {showYear ? <YearCell row={r} /> : null}
                    <TableCell className="whitespace-nowrap">
                      {fmtDate(r.projectedCloseDate)}
                    </TableCell>
                    <TableCell data-testid={`close-type-${r.rowId}`}>
                      {closeType(r) ?? "—"}
                    </TableCell>
                    <TableCell>
                      <DonorCell
                        organizationId={r.organizationId}
                        organizationName={r.organizationName}
                        organizationPriority={r.organizationPriority}
                        householdId={r.householdId}
                        householdName={r.householdName}
                        individualGiverPersonId={r.individualGiverPersonId}
                        individualGiverPersonName={r.individualGiverPersonName}
                        individualGiverPersonPriority={
                          r.individualGiverPersonPriority
                        }
                      />
                    </TableCell>
                    <TableCell>
                      <Link
                        href={`/opportunities/${r.opportunityId}`}
                        className="hover:underline"
                      >
                        {r.opportunityName ?? r.opportunityId}
                      </Link>
                    </TableCell>
                    <ScopeCells row={r} />
                    <TableCell className="text-muted-foreground">
                      {formatEnum(r.opportunityStage)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {pct(r.winProbability)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums font-medium">
                      {fmt(r.amount)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {fmt(r.weightedAmount)}
                    </TableCell>
                    <NewExpenseCell row={r} />
                  </TableRow>
                ))}
                <TableRow className="bg-muted/30 font-medium">
                  <TableCell colSpan={showYear ? 9 : 8}>Total open opportunities</TableCell>
                  <TableCell
                    className="text-right tabular-nums"
                    data-testid="row-open-total-ask"
                  >
                    {fmt(totalAsk)}
                  </TableCell>
                  <TableCell
                    className="text-right tabular-nums"
                    data-testid="row-open-total-weighted"
                  >
                    {fmt(totalWeighted)}
                  </TableCell>
                  <NewExpenseTotalCell rows={rows} testId="row-open-total-new-expense" />
                </TableRow>
              </>
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
