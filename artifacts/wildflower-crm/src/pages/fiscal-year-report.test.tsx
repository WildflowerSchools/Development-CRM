// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ data: null as unknown, params: null as unknown }));

vi.mock("@workspace/api-client-react", () => ({
  useGetFiscalYearReport: (_fyId: string, params: unknown) => {
    api.params = params;
    return { data: api.data, isLoading: false };
  },
  useListFiscalYears: () => ({ data: [] }),
  getGetFiscalYearReportQueryKey: () => ["report"],
  getListFiscalYearsQueryKey: () => ["fys"],
}));
vi.mock("@/lib/entity-filter-context", () => ({
  useEntityFilter: () => ({ selected: [] }),
}));
vi.mock("wouter", async (original) => ({
  ...(await original<typeof import("wouter")>()),
  useParams: () => ({ fyId: "fy2027" }),
}));

import FiscalYearReport from "./fiscal-year-report";

const open = (id: string, over: Record<string, unknown>) => ({
  rowId: `open:${id}`,
  fiscalYearId: "fy2027",
  bucket: "open",
  amount: "1000",
  weightedAmount: "500",
  winProbability: "0.5",
  opportunityId: id,
  opportunityName: `Example ${id}`,
  organizationId: "org-1",
  organizationName: "Example Fund",
  projectedCloseDate: "2027-02-15",
  projectedCloseMonthsOut: null,
  intendedUse: "Seed Fund",
  newExpenseAmount: null,
  otherRestrictions: ["Geography: Minnesota", "Notes: Example note"],
  monthAmounts: [{ month: "2027-02", amount: "1000", weightedAmount: "500" }],
  ...over,
});

const fy2027 = {
  id: "fy2027",
  label: "FY 2027",
  startDate: "2026-07-01",
  endDate: "2027-06-30",
};
const fy2028 = {
  id: "fy2028",
  label: "FY 2028",
  startDate: "2027-07-01",
  endDate: "2028-06-30",
};

describe("fiscal year report", () => {
  let root: Root;
  let container: HTMLDivElement;
  const text = (testId: string) =>
    container.querySelector(`[data-testid="${testId}"]`)?.textContent;

  beforeEach(async () => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    window.history.replaceState(null, "", "/fiscal-year-report/fy2027");
    api.data = {
      fiscalYear: fy2027,
      years: [{ fiscalYear: fy2027, totals: {} }],
      category: "revenue",
      totals: {},
      otherYearPledges: [],
      otherYearPledgesTotal: { amount: "0.00", weightedAmount: "0.00" },
      rows: [open("a", {}), open("b", { projectedCloseMonthsOut: 2 })],
    };
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(<FiscalYearReport />));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("shows a plain close date and says fixed or rolling", () => {
    expect(text("row-open:b")).toMatch(/^2\/15\/27Rolling/);
    expect(text("row-open:b")).not.toContain("from now");
    expect(text("close-type-open:a")).toBe("Fixed");
  });

  it("shows intended use and restriction notes", () => {
    expect(text("intended-use-open:a")).toBe("Seed Fund");
    expect(text("restrictions-open:a")).toBe(
      "Geography: MinnesotaNotes: Example note",
    );
  });

  it("shows money for new expenses and its total", async () => {
    expect(text("new-expense-open:a")).toBe("—");
    expect(text("row-open-total-new-expense")).toBe("—");
    api.data = {
      ...(api.data as object),
      rows: [open("a", { newExpenseAmount: "400" }), open("b", { newExpenseAmount: "0" }), open("c", {})],
    };
    await act(async () => root.render(<FiscalYearReport key="noted" />));
    expect(text("new-expense-open:a")).toBe("$400");
    expect(text("new-expense-open:b")).toBe("$0");
    expect(text("new-expense-open:c")).toBe("—");
    expect(text("row-open-total-new-expense")).toBe("$400");
  });

  it("totals one funder's opportunities in the month table", () => {
    const row = text("row-funder-organization:org-1");
    expect(row).toContain("Example Fund");
    expect(row).toMatch(/\$1,000.*\$1,000$/);
  });

  it("adds the following fiscal year on request", async () => {
    expect(api.params).toEqual({ category: "revenue" });
    expect(text("fiscal-year-open:a")).toBeUndefined();
    expect(container.textContent).not.toContain("Jun 2028");

    api.data = {
      ...(api.data as object),
      years: [
        { fiscalYear: fy2027, totals: { goal: "4000", weightedProjection: "1000" } },
        { fiscalYear: fy2028, totals: { goal: null, weightedProjection: "500" } },
      ],
      rows: [
        open("a", {}),
        open("c", {
          rowId: "open:c:fy2028",
          fiscalYearId: "fy2028",
          monthAmounts: [
            { month: "2028-06", amount: "1000", weightedAmount: "500" },
          ],
        }),
      ],
    };
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="report-years-2"]')!
        .click(),
    );

    expect(window.location.search).toContain("years=2");
    expect(api.params).toEqual({ category: "revenue", years: 2 });
    expect(container.querySelector("h1")?.textContent).toBe(
      "FY 2027 + FY 2028 · Grants / Revenue",
    );
    expect(text("report-summary-fy2027-total")).toContain("25%");
    expect(text("report-summary-fy2028-total")).toContain("No goal set");
    expect(text("fiscal-year-open:a")).toBe("FY 2027");
    expect(text("fiscal-year-open:c:fy2028")).toBe("FY 2028");
    const months = container.querySelectorAll(
      '[data-testid="report-funder-months"] th',
    );
    expect(months.length).toBe(26); // funder, 24 months, total
    expect(months[24]!.textContent).toContain("Jun 2028");
    expect(text("row-funder-months-total")).toMatch(/\$1,000$/);
  });

  it("shows pledges due from other years apart from the goal totals", async () => {
    expect(text("report-other-year-pledges")).toBeUndefined();
    api.data = {
      ...(api.data as object),
      otherYearPledges: [
        open("d", {
          rowId: "committed:d:fy2026",
          bucket: "committed",
          fiscalYearId: "fy2026",
          monthAmounts: [
            { month: "2026-05", amount: "600", weightedAmount: "600" },
            { month: null, amount: "400", weightedAmount: "400" },
          ],
        }),
      ],
      otherYearPledgesTotal: { amount: "1000.00", weightedAmount: "1000.00" },
    };
    await act(async () => root.render(<FiscalYearReport key="again" />));
    expect(text("fiscal-year-committed:d:fy2026")).toBe("FY 2026");
    expect(text("due-committed:d:fy2026")).toBe("May 2026No date");
    expect(text("row-other-year-total")).toBe("$1,000");
    expect(text("report-bucket-committed")).not.toContain("Example d");
    // Two open rows at $500 weighted, plus the $1,000 due.
    expect(text("row-funder-months-total")).toMatch(/\$2,000$/);
    expect(text("report-funder-months")).toContain("Before Jul 2026");
  });
});
