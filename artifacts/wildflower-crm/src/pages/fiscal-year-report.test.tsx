// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ data: null as unknown }));

vi.mock("@workspace/api-client-react", () => ({
  useGetFiscalYearReport: () => ({ data: api.data, isLoading: false }),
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
  otherRestrictions: ["Geography: Minnesota", "Notes: Example note"],
  monthAmounts: [{ month: "2027-02", amount: "1000", weightedAmount: "500" }],
  ...over,
});

describe("fiscal year report", () => {
  let root: Root;
  let container: HTMLDivElement;
  const text = (testId: string) =>
    container.querySelector(`[data-testid="${testId}"]`)?.textContent;

  beforeEach(async () => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    api.data = {
      fiscalYear: {
        id: "fy2027",
        label: "FY 2027",
        startDate: "2026-07-01",
        endDate: "2027-06-30",
      },
      category: "revenue",
      totals: {},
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

  it("totals one funder's opportunities in the month table", () => {
    const row = text("row-funder-organization:org-1");
    expect(row).toContain("Example Fund");
    expect(row).toMatch(/\$1,000.*\$1,000$/);
  });
});
