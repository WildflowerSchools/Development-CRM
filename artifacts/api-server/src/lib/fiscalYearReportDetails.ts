import { db } from "@workspace/db";
import {
  entities,
  fundableProjects,
  giftAllocations,
  pledgeAllocations,
  regions,
  schools,
} from "@workspace/db/schema";
import { eq, inArray, sql } from "drizzle-orm";
import {
  getFundingArrivalsByMonth,
  type ForecastCategory,
  type ForecastContribution,
} from "./goalForecast";

export type MonthAmount = {
  /** YYYY-MM, or null when the CRM holds no date for the money. */
  month: string | null;
  amount: string;
  weightedAmount: string;
};

export type FiscalYearReportRowDetails = {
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
  const [gifts, pledges] = await Promise.all([
    giftIds.length
      ? db
          .select({
            id: giftAllocations.id,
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
  ]);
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
            regionNames: namesFor(row.regionIds),
            seedFund: false,
            spendingStart: null,
            spendingEnd: null,
          },
        ] as const,
    ),
  ]);
}

/**
 * Descriptive detail for the FY report's rows: what the money is for, its
 * restrictions, and the month it arrived or is expected. Amounts and row
 * membership stay with getGoalForecast; remaining installment dates stay with
 * getFundingArrivalsByMonth. This only labels and splits those rows.
 */
export async function fiscalYearReportDetails(
  rows: ReportRow[],
  scope: { category: ForecastCategory; startDate: string; endDate: string },
): Promise<Map<string, FiscalYearReportRowDetails>> {
  const [scopes, arrivals] = await Promise.all([
    loadAllocationScopes(rows),
    getFundingArrivalsByMonth(scope.category),
  ]);

  const installments = new Map<string, DatedAmount[]>();
  for (const item of arrivals.items) {
    if (
      item.basis !== "explicit_payment" ||
      item.expectedDate == null ||
      item.amount == null
    )
      continue;
    const list = installments.get(item.opportunityId) ?? [];
    list.push({
      month: item.expectedDate.slice(0, 7),
      amount: Number(item.amount),
    });
    installments.set(item.opportunityId, list);
  }
  // Installments belong to the whole opportunity, so allocation rows of one
  // opportunity share a single split instead of each claiming the schedule.
  const opportunityTotals = new Map<string, number>();
  for (const row of rows) {
    if (row.opportunityId)
      opportunityTotals.set(
        row.opportunityId,
        (opportunityTotals.get(row.opportunityId) ?? 0) + Number(row.amount ?? 0),
      );
  }

  const details = new Map<string, FiscalYearReportRowDetails>();
  for (const row of rows) {
    const prefix = row.bucket === "received" ? "received" : "pledge";
    const allocations = row.allocationIds.flatMap(
      (id) => scopes.get(`${prefix}:${id}`) ?? [],
    );
    const amount = Number(row.amount ?? 0);
    const planned =
      (row.opportunityId && installments.get(row.opportunityId)) || [];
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
      intendedUse:
        [...new Set(allocations.map(intendedUseLabel).filter(Boolean))]
          .sort()
          .join("; ") || null,
      otherRestrictions: [...new Set(allocations.flatMap(restrictionLines))],
      monthAmounts: splitByShares(
        amount,
        row.bucket === "received" ? amount : Number(row.weightedAmount ?? 0),
        shares,
      ),
    });
  }
  return details;
}
