import { db } from "@workspace/db";
import {
  entities,
  fundableProjects,
  giftAllocations,
  giftsAndPayments,
  opportunitiesAndPledges,
  pledgeAllocations,
  regions,
  schools,
} from "@workspace/db/schema";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { capNewExpenseAmount, prorateNewExpenseAmount } from "./newExpenseAmount";
import {
  getFundingArrivalsByMonth,
  getGoalForecast,
  type ForecastCategory,
  type ForecastContribution,
  type FundingArrivalsByMonth,
} from "./goalForecast";

export type MonthAmount = {
  /** YYYY-MM, or null when the CRM holds no date for the money. */
  month: string | null;
  amount: string;
  weightedAmount: string;
};

export type FiscalYearReportRowDetails = {
  newExpenseAmount: string | null;
  intendedUse: string | null;
  otherRestrictions: string[];
  monthAmounts: MonthAmount[];
};

/** The report route may hold amounts at display scale, hence nullable. */
type ReportRow = Omit<ForecastContribution, "amount"> & {
  amount: string | null;
};

type AllocationScope = {
  id: string;
  /** What is still noted as for new expenses; null when nobody has said. */
  newExpenseAmount: string | null;
  entityName: string | null;
  intendedUsage: string | null;
  fundableProjectId: string | null;
  projectName: string | null;
  seedFund: boolean;
  regionalRestrictionType: string;
  otherRestrictionType: string;
  timeRestrictionType: string;
  schoolName: string | null;
  regionNames: string[];
  spendingStart: string | null;
  spendingEnd: string | null;
  restrictionDescription: string | null;
  purposeVerbatim: string | null;
  notes: string | null;
};

const USAGE_LABELS: Record<string, string> = {
  gen_ops: "General operating",
  growth: "Growth",
  school_startup: "School startup",
  teacher_training: "Teacher training",
  project: "Project",
};

const AXIS_LABELS: Record<string, string> = {
  donor_restricted: "donor-restricted",
  wf_restricted: "WF board-designated",
};

/** What an allocation's money is for, e.g. "Wildflower Foundation · Growth". */
export function intendedUseLabel(
  a: Pick<
    AllocationScope,
    | "entityName"
    | "intendedUsage"
    | "fundableProjectId"
    | "projectName"
    | "seedFund"
  >,
): string | null {
  // The live Seed Fund project id carries stray whitespace, so compare trimmed.
  if (a.seedFund || a.fundableProjectId?.trim() === "seed_fund")
    return "Seed Fund";
  const usage =
    a.projectName ??
    (a.intendedUsage
      ? (USAGE_LABELS[a.intendedUsage] ?? a.intendedUsage)
      : null);
  return [a.entityName, usage].filter(Boolean).join(" · ") || null;
}

const longDate = (value: string) =>
  new Date(`${value}T00:00:00Z`).toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    year: "numeric",
  });

/** One line per restriction or note recorded on an allocation. */
export function restrictionLines(
  a: Pick<
    AllocationScope,
    | "regionalRestrictionType"
    | "otherRestrictionType"
    | "timeRestrictionType"
    | "schoolName"
    | "regionNames"
    | "spendingStart"
    | "spendingEnd"
    | "restrictionDescription"
    | "purposeVerbatim"
    | "notes"
  >,
): string[] {
  const line = (label: string, value: string | null, axis: string | null) => {
    const kind = axis ? (AXIS_LABELS[axis] ?? null) : null;
    if (!value && !kind) return null;
    return `${label}: ${value && kind ? `${value} (${kind})` : (value ?? kind)}`;
  };
  const spending =
    a.spendingStart && a.spendingEnd
      ? `spend ${longDate(a.spendingStart)} to ${longDate(a.spendingEnd)}`
      : a.spendingStart
        ? `spend from ${longDate(a.spendingStart)}`
        : a.spendingEnd
          ? `spend by ${longDate(a.spendingEnd)}`
          : null;
  const text = (value: string | null) => value?.trim() || null;
  const verbatim = text(a.purposeVerbatim);
  return [
    line("Geography", a.regionNames.join(", ") || null, a.regionalRestrictionType),
    line("Year", spending, a.timeRestrictionType),
    line("School", a.schoolName, null),
    line("Other", text(a.restrictionDescription), a.otherRestrictionType),
    verbatim ? `Donor language: “${verbatim}”` : null,
    line("Notes", text(a.notes), null),
  ].filter((value): value is string => value != null);
}

type DatedAmount = { month: string; amount: number };

/**
 * Split a total over months. Installments due inside the fiscal year are used
 * first (scaled down together when they exceed the total), then installments
 * outside it, oldest first. Whatever is left falls on `fallbackMonth`, which
 * is null when nothing dates the money.
 */
export function monthShares(
  total: number,
  installments: DatedAmount[],
  startMonth: string,
  endMonth: string,
  fallbackMonth: string | null,
): Array<{ month: string | null; share: number }> {
  if (total <= 0) return [{ month: fallbackMonth, share: 1 }];
  const shares = new Map<string | null, number>();
  const add = (month: string | null, amount: number) => {
    if (amount > 0) shares.set(month, (shares.get(month) ?? 0) + amount / total);
  };
  const inYear = installments.filter(
    (i) => i.month >= startMonth && i.month <= endMonth,
  );
  const scheduled = inYear.reduce((sum, i) => sum + i.amount, 0);
  const scale = scheduled > total ? total / scheduled : 1;
  for (const i of inYear) add(i.month, i.amount * scale);
  let left = Math.max(0, total - scheduled);
  for (const i of installments
    .filter((row) => !inYear.includes(row))
    .sort((a, b) => a.month.localeCompare(b.month))) {
    const placed = Math.min(left, i.amount);
    add(i.month, placed);
    left -= placed;
  }
  if (left >= 0.005 || shares.size === 0) add(fallbackMonth, left);
  return [...shares]
    .map(([month, share]) => ({ month, share }))
    .sort((a, b) => (a.month ?? "9999").localeCompare(b.month ?? "9999"));
}

/**
 * Split pledge money due by `endMonth` among pledge amounts credited to fiscal
 * years outside the report. The report's own rows use the payment plan first
 * (`reportedTotal`, placed by monthShares), so nothing is counted twice. Money
 * with no date counts only for earlier years, where it should have been paid.
 */
export function placeOtherYearDue(
  plan: { installments: DatedAmount[]; undated: number },
  reportedTotal: number,
  startMonth: string,
  endMonth: string,
  pledges: Array<{ amount: number; earlierYear: boolean }>,
): Array<Array<{ month: string | null; amount: number }>> {
  const cents = (value: number) => Math.round(value * 100);
  const used = new Map<string | null, number>();
  if (reportedTotal > 0)
    for (const { month, share } of monthShares(
      reportedTotal,
      plan.installments,
      startMonth,
      endMonth,
      null,
    ))
      used.set(month, cents(share * reportedTotal));
  const byMonth = new Map<string, number>();
  for (const { month, amount } of plan.installments)
    if (month <= endMonth)
      byMonth.set(month, (byMonth.get(month) ?? 0) + cents(amount));
  const due = [
    ...[...byMonth]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, amount]) => ({
        month: month as string | null,
        left: amount - (used.get(month) ?? 0),
      })),
    { month: null, left: cents(plan.undated) - (used.get(null) ?? 0) },
  ];
  return pledges.map((pledge) => {
    let need = cents(pledge.amount);
    const placed: Array<{ month: string | null; amount: number }> = [];
    for (const part of due) {
      if (part.month == null && !pledge.earlierYear) continue;
      const take = Math.min(need, part.left);
      if (take <= 0) continue;
      part.left -= take;
      need -= take;
      placed.push({ month: part.month, amount: take / 100 });
    }
    return placed;
  });
}

const trimDecimal = (value: number) =>
  value.toFixed(12).replace(/0+$/, "").replace(/\.$/, "");

/** Split a row by shares. The last month takes the rounding remainder. */
export function splitByShares(
  amount: number,
  weightedAmount: number,
  shares: Array<{ month: string | null; share: number }>,
): MonthAmount[] {
  let amountLeft = amount;
  let weightedLeft = weightedAmount;
  return shares.map(({ month, share }, index) => {
    const last = index === shares.length - 1;
    const part = last ? amountLeft : Math.round(amount * share * 100) / 100;
    const weighted = last
      ? weightedLeft
      : Math.round(weightedAmount * share * 100) / 100;
    amountLeft -= part;
    weightedLeft -= weighted;
    return {
      month,
      amount: trimDecimal(part),
      weightedAmount: trimDecimal(weighted),
    };
  });
}

async function loadAllocationScopes(
  rows: ReportRow[],
): Promise<Map<string, AllocationScope>> {
  const idsFor = (received: boolean) =>
    rows
      .filter((row) => (row.bucket === "received") === received)
      .flatMap((row) => row.allocationIds);
  const giftIds = idsFor(true);
  const pledgeIds = idsFor(false);
  const schoolName = sql<
    string | null
  >`COALESCE(${schools.shortName}, ${schools.name})`;
  const [gifts, pledges, carried] = await Promise.all([
    giftIds.length
      ? db
          .select({
            id: giftAllocations.id,
            newExpenseAmount: giftAllocations.newExpenseAmount,
            entityName: entities.name,
            intendedUsage: giftAllocations.intendedUsage,
            fundableProjectId: giftAllocations.fundableProjectId,
            projectName: fundableProjects.name,
            seedFund: giftAllocations.seedFund,
            regionalRestrictionType: giftAllocations.regionalRestrictionType,
            otherRestrictionType: giftAllocations.otherRestrictionType,
            timeRestrictionType: giftAllocations.timeRestrictionType,
            schoolName,
            regionIds: giftAllocations.regionIds,
            spendingStart: giftAllocations.spendingStart,
            spendingEnd: giftAllocations.spendingEnd,
            restrictionDescription: giftAllocations.restrictionDescription,
            purposeVerbatim: giftAllocations.purposeVerbatim,
          })
          .from(giftAllocations)
          .leftJoin(entities, eq(entities.id, giftAllocations.entityId))
          .leftJoin(
            fundableProjects,
            eq(fundableProjects.id, giftAllocations.fundableProjectId),
          )
          .leftJoin(schools, eq(schools.id, giftAllocations.schoolRecipientId))
          .where(inArray(giftAllocations.id, giftIds))
      : [],
    pledgeIds.length
      ? db
          .select({
            id: pledgeAllocations.id,
            newExpenseAmount: pledgeAllocations.newExpenseAmount,
            entityName: entities.name,
            intendedUsage: pledgeAllocations.intendedUsage,
            fundableProjectId: pledgeAllocations.fundableProjectId,
            projectName: fundableProjects.name,
            regionalRestrictionType: pledgeAllocations.regionalRestrictionType,
            otherRestrictionType: pledgeAllocations.otherRestrictionType,
            timeRestrictionType: pledgeAllocations.timeRestrictionType,
            schoolName,
            regionIds: pledgeAllocations.regionIds,
            restrictionDescription: pledgeAllocations.restrictionDescription,
            purposeVerbatim: pledgeAllocations.purposeVerbatim,
            notes: pledgeAllocations.notes,
          })
          .from(pledgeAllocations)
          .leftJoin(entities, eq(entities.id, pledgeAllocations.entityId))
          .leftJoin(
            fundableProjects,
            eq(fundableProjects.id, pledgeAllocations.fundableProjectId),
          )
          .leftJoin(
            schools,
            eq(schools.id, pledgeAllocations.schoolRecipientId),
          )
          .where(inArray(pledgeAllocations.id, pledgeIds))
      : [],
    // New-expense money already on payments of these pledge allocations.
    pledgeIds.length
      ? db
          .select({
            id: giftAllocations.sourcePledgeAllocationId,
            amount: sql<string>`COALESCE(SUM(${giftAllocations.newExpenseAmount}), 0)::text`,
          })
          .from(giftAllocations)
          .innerJoin(
            giftsAndPayments,
            eq(giftsAndPayments.id, giftAllocations.giftId),
          )
          .where(
            and(
              inArray(giftAllocations.sourcePledgeAllocationId, pledgeIds),
              isNull(giftsAndPayments.archivedAt),
            ),
          )
          .groupBy(giftAllocations.sourcePledgeAllocationId)
      : [],
  ]);
  const carriedById = new Map(
    carried.map((row) => [row.id, Number(row.amount)] as const),
  );
  const regionIds = [
    ...new Set([...gifts, ...pledges].flatMap((row) => row.regionIds ?? [])),
  ];
  const regionNames = new Map(
    regionIds.length
      ? (
          await db
            .select({ id: regions.id, name: regions.name })
            .from(regions)
            .where(inArray(regions.id, regionIds))
        ).map((row) => [row.id, row.name] as const)
      : [],
  );
  const namesFor = (ids: string[] | null) =>
    (ids ?? []).map((id) => regionNames.get(id) ?? id);
  return new Map<string, AllocationScope>([
    ...gifts.map(
      (row) =>
        [
          `received:${row.id}`,
          { ...row, regionNames: namesFor(row.regionIds), notes: null },
        ] as const,
    ),
    ...pledges.map(
      (row) =>
        [
          `pledge:${row.id}`,
          {
            ...row,
            newExpenseAmount:
              row.newExpenseAmount == null
                ? null
                : Math.max(
                    0,
                    Number(row.newExpenseAmount) -
                      (carriedById.get(row.id) ?? 0),
                  ).toFixed(2),
            regionNames: namesFor(row.regionIds),
            seedFund: false,
            spendingStart: null,
            spendingEnd: null,
          },
        ] as const,
    ),
  ]);
}

function describeScope(row: ReportRow, scopes: Map<string, AllocationScope>) {
  const prefix = row.bucket === "received" ? "received" : "pledge";
  const allocations = row.allocationIds.flatMap(
    (id) => scopes.get(`${prefix}:${id}`) ?? [],
  );
  const noted = allocations.flatMap((a) => a.newExpenseAmount ?? []);
  return {
    newExpenseAmount: noted.length
      ? capNewExpenseAmount(
          noted.reduce((sum, value) => sum + Number(value), 0).toFixed(2),
          Number(row.amount ?? 0).toFixed(2),
        )
      : null,
    intendedUse:
      [
        ...new Set([
          ...(row.bucket === "open" && !row.entityId && !row.fundableProjectId
            ? ["Fund not decided"]
            : []),
          ...allocations.map(intendedUseLabel).filter(Boolean),
        ]),
      ]
        .sort()
        .join("; ") || null,
    otherRestrictions: [...new Set(allocations.flatMap(restrictionLines))],
  };
}

type PaymentPlan = {
  status: "pledge" | "open";
  installments: DatedAmount[];
  undated: number;
};

/** Each opportunity's remaining installments and unpaid money with no date. */
function paymentPlans(arrivals: FundingArrivalsByMonth) {
  const plans = new Map<string, PaymentPlan>();
  for (const item of arrivals.items) {
    if (item.amount == null) continue;
    const plan = plans.get(item.opportunityId) ?? {
      status: item.status,
      installments: [],
      undated: 0,
    };
    if (item.basis === "explicit_payment" && item.expectedDate != null)
      plan.installments.push({
        month: item.expectedDate.slice(0, 7),
        amount: Number(item.amount),
      });
    else if (item.basis === "unscheduled") plan.undated += Number(item.amount);
    else continue;
    plans.set(item.opportunityId, plan);
  }
  return plans;
}

/**
 * Installments belong to the whole opportunity, so allocation rows of one
 * opportunity share a single split instead of each claiming the schedule.
 */
function totalsByOpportunity(rows: ReportRow[]) {
  const totals = new Map<string, number>();
  for (const row of rows) {
    if (row.opportunityId)
      totals.set(
        row.opportunityId,
        (totals.get(row.opportunityId) ?? 0) + Number(row.amount ?? 0),
      );
  }
  return totals;
}

/**
 * Descriptive detail for the FY report's rows: what the money is for, its
 * restrictions, and the month it arrived or is expected. Amounts and row
 * membership stay with getGoalForecast; remaining installment dates stay with
 * getFundingArrivalsByMonth. This only labels and splits those rows.
 */
export async function fiscalYearReportDetails(
  rows: ReportRow[],
  scope: {
    category: ForecastCategory;
    startDate: string;
    endDate: string;
    arrivals?: FundingArrivalsByMonth;
  },
): Promise<Map<string, FiscalYearReportRowDetails>> {
  const [scopes, arrivals] = await Promise.all([
    loadAllocationScopes(rows),
    scope.arrivals ?? getFundingArrivalsByMonth(scope.category),
  ]);
  const plans = paymentPlans(arrivals);
  const opportunityTotals = totalsByOpportunity(rows);

  const details = new Map<string, FiscalYearReportRowDetails>();
  for (const row of rows) {
    const amount = Number(row.amount ?? 0);
    const planned =
      (row.opportunityId && plans.get(row.opportunityId)?.installments) || [];
    // A pledge without a payment plan has no estimated receipt date. An open
    // opportunity without one is expected on its projected close date.
    const fallbackMonth =
      row.bucket === "open" && planned.length === 0
        ? (row.projectedCloseDate?.slice(0, 7) ?? null)
        : null;
    const shares =
      row.bucket === "received"
        ? [{ month: row.dateReceived?.slice(0, 7) ?? null, share: 1 }]
        : monthShares(
            opportunityTotals.get(row.opportunityId ?? "") ?? amount,
            planned,
            scope.startDate.slice(0, 7),
            scope.endDate.slice(0, 7),
            fallbackMonth,
          );
    details.set(row.rowId, {
      ...describeScope(row, scopes),
      monthAmounts: splitByShares(
        amount,
        row.bucket === "received" ? amount : Number(row.weightedAmount ?? 0),
        shares,
      ),
    });
  }
  return details;
}

/**
 * Unpaid pledge money the report's own rows miss because it is credited to
 * another fiscal year, although it is due by the end of the report. How much
 * of a pledge is unpaid per year stays with getGoalForecast and when it is due
 * stays with getFundingArrivalsByMonth; this only matches the two.
 */
export async function otherYearPledgesDue(
  reportedRows: ReportRow[],
  scope: {
    category: ForecastCategory;
    startDate: string;
    endDate: string;
    arrivals: FundingArrivalsByMonth;
    fiscalYearIds: string[];
    entityIds: string[];
    viewer: Parameters<typeof getGoalForecast>[0]["viewer"];
  },
) {
  const endMonth = scope.endDate.slice(0, 7);
  const plans = paymentPlans(scope.arrivals);
  const dueIds = [...plans]
    .filter(
      ([, plan]) =>
        plan.status === "pledge" &&
        (plan.undated > 0 || plan.installments.some((i) => i.month <= endMonth)),
    )
    .map(([id]) => id);
  if (dueIds.length === 0) return [];
  const years = (
    await db
      .selectDistinct({ id: pledgeAllocations.grantYear })
      .from(pledgeAllocations)
      .innerJoin(
        opportunitiesAndPledges,
        eq(opportunitiesAndPledges.id, pledgeAllocations.pledgeOrOpportunityId),
      )
      .where(
        and(
          inArray(pledgeAllocations.pledgeOrOpportunityId, dueIds),
          isNull(opportunitiesAndPledges.archivedAt),
        ),
      )
  )
    .map((row) => row.id)
    .filter((id) => id == null || !scope.fiscalYearIds.includes(id))
    .sort((a, b) => (a ?? "~").localeCompare(b ?? "~"));

  const firstYear = scope.fiscalYearIds[0]!;
  const byOpportunity = new Map<
    string,
    Array<ForecastContribution & { fiscalYearId: string | null }>
  >();
  // One year at a time: each call is several queries on a shared pool.
  for (const fiscalYearId of years) {
    const { committedRows } = await getGoalForecast({
      fiscalYearId,
      entityIds: scope.entityIds,
      viewer: scope.viewer,
    });
    for (const row of committedRows) {
      if (row.category !== scope.category || !row.opportunityId) continue;
      const list = byOpportunity.get(row.opportunityId) ?? [];
      list.push({
        ...row,
        fiscalYearId,
        rowId: `${row.rowId}:${fiscalYearId ?? "none"}`,
      });
      byOpportunity.set(row.opportunityId, list);
    }
  }

  const reported = totalsByOpportunity(reportedRows);
  const placed = [...byOpportunity].flatMap(([opportunityId, rows]) => {
    const plan = plans.get(opportunityId);
    if (!plan) return [];
    const due = placeOtherYearDue(
      plan,
      reported.get(opportunityId) ?? 0,
      scope.startDate.slice(0, 7),
      endMonth,
      rows.map((row) => ({
        amount: Number(row.amount),
        earlierYear: row.fiscalYearId != null && row.fiscalYearId < firstYear,
      })),
    );
    return rows.flatMap((row, index) =>
      due[index]!.length ? [{ row, due: due[index]! }] : [],
    );
  });
  const scopes = await loadAllocationScopes(placed.map(({ row }) => row));
  return placed
    .map(({ row, due }) => {
      const amount = due.reduce((sum, part) => sum + part.amount, 0);
      const probability = Number(row.winProbability ?? 0);
      const details = describeScope(row, scopes);
      return {
        ...row,
        amount: trimDecimal(amount),
        weightedAmount: trimDecimal(amount * probability),
        ...details,
        // The row holds only the part due, so it takes that part's share.
        newExpenseAmount: prorateNewExpenseAmount(
          details.newExpenseAmount,
          amount.toFixed(2),
          Number(row.amount).toFixed(2),
        ),
        monthAmounts: due.map((part) => ({
          month: part.month,
          amount: trimDecimal(part.amount),
          weightedAmount: trimDecimal(part.amount * probability),
        })),
      };
    })
    .sort((a, b) => Number(b.amount) - Number(a.amount));
}
