import { z } from "zod";
import { db } from "@workspace/db";
import {
  capacityRatingEnum,
  connectionStatusEnum,
  disbursementModelEnum,
  enthusiasmEnum,
  entityTypeEnum,
  fundEnum,
  intendedUsageEnum,
  interactionKindEnum,
  loanOrGrantEnum,
  opportunityLossTypeEnum,
  opportunityStageEnum,
  opportunityStatusEnum,
  opportunityTypeEnum,
  priorityEnum,
  taskKindEnum,
  taskStatusEnum,
} from "@workspace/db/schema";
import { sql, type SQL } from "drizzle-orm";
import { invokeAppRead } from "./chiefAppReads";
import { inputSchema } from "./chiefOfStaffSchemas";
import { identityVisibleSql, maskDonorNameByIdsSql, maskNameSql } from "./identityVisibility";
import { chicagoToday } from "./effectiveProjectedCloseDate";
import type { ChiefViewer } from "./chiefOfStaffRead";
import searchRouter from "../routes/search";
import opportunitiesRouter from "../routes/opportunitiesAndPledges";
import tasksRouter from "../routes/tasks";
import usersRouter from "../routes/users";
import notesRouter from "../routes/notes";
import allocationsRouter from "../routes/pledgeAllocations";
import expectedPaymentsRouter from "../routes/pledgeExpectedPayments";
import lookupsRouter from "../routes/lookups";

const id = z.string().trim().min(1).max(300);
const text = z.string().trim().min(1).max(300);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const paging = {
  limit: z.number().int().min(1).max(100).default(25),
  page: z.number().int().min(1).max(10_000).default(1),
};

export const chiefLookupSchemas = {
  search_records: z.object({
    query: text,
    types: z.array(z.enum(["person", "organization", "household", "opportunity"])).max(4).optional(),
  }).strict(),
  get_opportunity: z.object({ id }).strict(),
  list_opportunities: z.object({
    ...paging,
    owner: z.union([z.literal("me"), z.literal("anyone"), id]).default("me"),
    status: z.array(z.enum(["open", "pledge", "cash_in", "dormant", "lost"])).max(5).optional(),
    stage: z.array(z.enum(opportunityStageEnum.enumValues)).max(10).optional(),
    view: z.enum(["opportunities", "pledges"]).optional(),
    worklist: z.enum(["no_formal_agreement", "commitment_verbal", "commitment_informal_written", "commitment_formal_agreement", "committed_unpaid", "partially_paid", "overdue_fixed_close"]).optional(),
    organizationId: id.optional(),
    householdId: id.optional(),
    individualGiverPersonId: id.optional(),
    search: text.optional(),
  }).strict(),
  list_expected_payments: z.object({
    limit: paging.limit,
    offset: z.number().int().min(0).max(100_000).default(0),
    from: date.optional(),
    to: date.optional(),
    owner: z.union([z.literal("me"), z.literal("anyone"), id]).default("anyone"),
    organizationId: id.optional(),
    householdId: id.optional(),
    individualGiverPersonId: id.optional(),
  }).strict(),
  list_action_items: z.object({
    ...paging,
    owner: z.union([z.literal("me"), z.literal("anyone"), id]).default("anyone"),
    status: z.array(z.enum(taskStatusEnum.enumValues)).max(4).default(["open", "waiting"]),
    dueBefore: date.optional(),
    dueAfter: date.optional(),
    personId: id.optional(),
    organizationId: id.optional(),
    householdId: id.optional(),
    opportunityId: id.optional(),
    search: text.optional(),
  }).strict(),
  list_team_members: z.object({}).strict(),
  list_lookups: z.object({ regionSearch: text.optional() }).strict(),
};
export type ChiefLookupName = keyof typeof chiefLookupSchemas;

const DESCRIPTIONS: Record<ChiefLookupName, string> = {
  search_records: "Find people, organizations, households and opportunities by name (typos, punctuation and spacing tolerated; & and \"and\" match each other), or by email address or website domain. Anonymous names are masked. Search before creating anything.",
  get_opportunity: "One opportunity or pledge: stage, status, amounts, dates, owner, donor, allocations, expected payments, payments received, recent tasks and notes.",
  list_opportunities: "Opportunities and pledges, the same list as the Opportunities and Pledges pages. owner defaults to the signed-in user; use \"anyone\" for the whole team. Each row carries commitmentEvidenceLevel. worklist no_formal_agreement lists commitments backed only by a verbal or informal written yes; commitment_verbal, commitment_informal_written and commitment_formal_agreement list commitments at that level.",
  list_expected_payments: "Expected pledge payments on open pledges, by date. Without from, overdue ones are included; to defaults to 30 days from today.",
  list_action_items: "Tasks for any owner or the whole team (open and waiting by default), with due-date and linked-record filters.",
  list_team_members: "Active CRM users with id, name, email and role, for choosing owners.",
  list_lookups: "Allowed values for stages, statuses, loss types, types, purposes, funds, priority, capacity, enthusiasm, connection status, task status/kind, fundable projects, interests in use, and regions (filter with regionSearch).",
};

export const CHIEF_LOOKUP_TOOLS = (Object.keys(chiefLookupSchemas) as ChiefLookupName[]).map((name) => ({
  name,
  description: DESCRIPTIONS[name],
  inputSchema: inputSchema(chiefLookupSchemas[name]),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}));

type Row = Record<string, unknown>;
const ownerFilter = (owner: string, viewer: ChiefViewer) =>
  owner === "anyone" ? undefined : owner === "me" ? viewer.id : owner;
const pickPage = (value: unknown) => value as { data: Row[]; pagination?: { page: number; limit: number; total: number } };

async function searchRecords(viewer: ChiefViewer, args: z.infer<typeof chiefLookupSchemas.search_records>) {
  const wanted = new Set(args.types ?? ["person", "organization", "household", "opportunity"]);
  const results: Row[] = [];
  const q = args.query.trim().toLowerCase();
  const looksLikeEmail = q.includes("@");
  const domain = (looksLikeEmail ? q.split("@").pop() : q)
    ?.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
  const looksLikeDomain = !!domain && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain);
  if (looksLikeEmail || looksLikeDomain) {
    if (wanted.has("person")) {
      const rows = await db.execute(sql`
        SELECT DISTINCT p.id, ${maskNameSql(sql`p.full_name`, sql`p.anonymous`, sql`p.owner_user_id`, viewer)} AS label,
          e.email AS "matchedEmail", p.owner_user_id AS "ownerUserId"
        FROM emails e JOIN people p ON p.id = e.person_id
        WHERE p.archived_at IS NULL
          AND ${looksLikeEmail ? sql`lower(e.email) = ${q}` : sql`lower(split_part(e.email, '@', 2)) = ${domain}`}
          AND ${identityVisibleSql(sql`p.anonymous`, sql`p.owner_user_id`, viewer)}
        LIMIT 20`);
      results.push(...(rows.rows as Row[]).map((r) => ({ type: "person", ...r, appLink: `/individuals/${r.id}` })));
    }
    if (wanted.has("organization") && looksLikeDomain && !looksLikeEmail) {
      const rows = await db.execute(sql`
        SELECT o.id, ${maskNameSql(sql`o.name`, sql`o.anonymous`, sql`o.owner_user_id`, viewer)} AS label,
          o.website, o.owner_user_id AS "ownerUserId"
        FROM organizations o
        WHERE o.archived_at IS NULL
          AND (lower(o.email_domain) = ${domain}
            OR regexp_replace(regexp_replace(lower(coalesce(o.website, '')), '^https?://(www\\.)?', ''), '/.*$', '') = ${domain})
        LIMIT 20`);
      results.push(...(rows.rows as Row[]).map((r) => ({ type: "organization", ...r, appLink: `/organizations/${r.id}` })));
    }
    if (results.length) return { rows: results, matchedBy: looksLikeEmail ? "email" : "domain" };
  }
  const found = await invokeAppRead(searchRouter, "/search", viewer, { query: { q: args.query } }) as Record<string, Row[]>;
  const pages: Record<string, string> = { person: "individuals", organization: "organizations", household: "households", opportunity: "opportunities" };
  for (const [key, type] of [["people", "person"], ["organizations", "organization"], ["households", "household"], ["opportunities", "opportunity"]] as const) {
    if (!wanted.has(type)) continue;
    for (const row of found[key] ?? []) results.push({ ...row, type, appLink: `/${pages[type]}/${row.id}` });
  }
  return { rows: results, matchedBy: "name" };
}

async function getOpportunity(viewer: ChiefViewer, args: { id: string }) {
  const opportunity = await invokeAppRead(opportunitiesRouter, "/opportunities-and-pledges/:id", viewer, { params: { id: args.id } }) as Row;
  const query = { pledgeOrOpportunityId: args.id, limit: 100 };
  const [allocations, expectedPayments, tasks, notes] = await Promise.all([
    invokeAppRead(allocationsRouter, "/pledge-allocations", viewer, { query }),
    invokeAppRead(expectedPaymentsRouter, "/pledge-expected-payments", viewer, { query }),
    invokeAppRead(tasksRouter, "/tasks", viewer, { query: { opportunityId: args.id, limit: 20 } }),
    invokeAppRead(notesRouter, "/notes", viewer, { query: { opportunityId: args.id, limit: 10 } }),
  ]);
  const { quickbooksCustomerId: _private, ...publicOpportunity } = opportunity;
  return {
    opportunity: publicOpportunity,
    allocations: pickPage(allocations).data,
    expectedPayments: pickPage(expectedPayments).data,
    recentTasks: pickPage(tasks).data,
    recentNotes: pickPage(notes).data.map((n) => ({ ...n, body: typeof n.body === "string" ? n.body.slice(0, 2000) : n.body })),
    appLink: `/${opportunity.writtenPledge ? "pledges" : "opportunities"}/${args.id}`,
  };
}

async function listOpportunities(viewer: ChiefViewer, args: z.infer<typeof chiefLookupSchemas.list_opportunities>) {
  const owner = ownerFilter(args.owner, viewer);
  const result = pickPage(await invokeAppRead(opportunitiesRouter, "/opportunities-and-pledges", viewer, { query: {
    limit: args.limit, page: args.page,
    ...(owner ? { ownerUserId: [owner] } : {}),
    ...(args.status ? { status: args.status } : {}),
    ...(args.stage ? { stage: args.stage } : {}),
    ...(args.view ? { pledgeView: args.view } : {}),
    ...(args.worklist ? { worklist: args.worklist } : {}),
    ...(args.organizationId ? { organizationId: args.organizationId } : {}),
    ...(args.householdId ? { householdId: args.householdId } : {}),
    ...(args.individualGiverPersonId ? { individualGiverPersonId: args.individualGiverPersonId } : {}),
    ...(args.search ? { search: args.search } : {}),
  } }));
  return {
    rows: result.data.map(({ quickbooksCustomerId: _private, ...row }) => row),
    pagination: result.pagination,
  };
}

async function listExpectedPayments(viewer: ChiefViewer, args: z.infer<typeof chiefLookupSchemas.list_expected_payments>) {
  const to = args.to ?? (() => {
    const d = new Date(`${chicagoToday()}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 30);
    return d.toISOString().slice(0, 10);
  })();
  const owner = ownerFilter(args.owner, viewer);
  const filters: SQL[] = [
    sql`op.archived_at IS NULL`, sql`op.status::text = 'pledge'`, sql`pep.expected_date <= ${to}`,
  ];
  if (args.from) filters.push(sql`pep.expected_date >= ${args.from}`);
  if (owner) filters.push(sql`op.owner_user_id = ${owner}`);
  if (args.organizationId) filters.push(sql`op.organization_id = ${args.organizationId}`);
  if (args.householdId) filters.push(sql`op.household_id = ${args.householdId}`);
  if (args.individualGiverPersonId) filters.push(sql`op.individual_giver_person_id = ${args.individualGiverPersonId}`);
  const donorName = sql`COALESCE(o.name, h.name, p.full_name)`;
  const rows = (await db.execute(sql`
    SELECT pep.id, pep.expected_date AS "expectedDate", pep.amount, pep.notes,
      op.id AS "pledgeId",
      ${maskDonorNameByIdsSql(sql`op.name`, sql`op.organization_id`, sql`op.individual_giver_person_id`, viewer)} AS "pledgeName",
      ${maskDonorNameByIdsSql(donorName, sql`op.organization_id`, sql`op.individual_giver_person_id`, viewer)} AS "donorName",
      op.owner_user_id AS "ownerUserId", op.awarded_amount AS "awardedAmount", op.paid,
      (pep.expected_date < ${chicagoToday()}) AS overdue
    FROM pledge_expected_payments pep
    JOIN opportunities_and_pledges op ON op.id = pep.pledge_or_opportunity_id
    LEFT JOIN organizations o ON o.id = op.organization_id
    LEFT JOIN households h ON h.id = op.household_id
    LEFT JOIN people p ON p.id = op.individual_giver_person_id
    WHERE ${sql.join(filters, sql` AND `)}
    ORDER BY pep.expected_date, pep.id
    LIMIT ${args.limit + 1} OFFSET ${args.offset}`)).rows as Row[];
  return {
    rows: rows.slice(0, args.limit).map((r) => ({ ...r, appLink: `/pledges/${r.pledgeId}` })),
    to, nextOffset: rows.length > args.limit ? args.offset + args.limit : null,
  };
}

async function listActionItems(viewer: ChiefViewer, args: z.infer<typeof chiefLookupSchemas.list_action_items>) {
  const owner = ownerFilter(args.owner, viewer);
  const { owner: _owner, ...filters } = args;
  const result = pickPage(await invokeAppRead(tasksRouter, "/tasks", viewer, { query: {
    ...Object.fromEntries(Object.entries(filters).filter(([, v]) => v !== undefined)),
    ...(owner ? { assigneeUserId: owner } : {}),
  } }));
  return { rows: result.data, pagination: result.pagination };
}

async function listTeamMembers(viewer: ChiefViewer) {
  const users = await invokeAppRead(usersRouter, "/users", viewer) as Row[];
  return {
    rows: users.map((u) => ({
      id: u.id,
      name: u.displayName || [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email,
      email: u.email,
      role: u.role,
    })),
  };
}

async function listLookups(viewer: ChiefViewer, args: { regionSearch?: string }) {
  const [projects, interests, regions] = await Promise.all([
    invokeAppRead(lookupsRouter, "/fundable-projects", viewer) as Promise<Row[]>,
    db.execute(sql`
      SELECT kind, value FROM (
        SELECT 'thematic' AS kind, unnest(interests_thematic) AS value FROM people WHERE archived_at IS NULL
        UNION ALL SELECT 'ages', unnest(interests_ages) FROM people WHERE archived_at IS NULL
        UNION ALL SELECT 'governanceModels', unnest(interests_gov_models) FROM people WHERE archived_at IS NULL
        UNION ALL SELECT 'thematic', unnest(interests_thematic) FROM organizations WHERE archived_at IS NULL
        UNION ALL SELECT 'ages', unnest(interests_ages) FROM organizations WHERE archived_at IS NULL
        UNION ALL SELECT 'governanceModels', unnest(interests_gov_models) FROM organizations WHERE archived_at IS NULL
      ) x WHERE value IS NOT NULL AND value <> '' GROUP BY kind, value ORDER BY kind, count(*) DESC LIMIT 300`),
    args.regionSearch
      ? db.execute(sql`SELECT id, name, display_path AS "displayPath", type::text AS type FROM regions
          WHERE archived_at IS NULL AND (name ILIKE ${`%${args.regionSearch}%`} OR display_path ILIKE ${`%${args.regionSearch}%`})
          ORDER BY name LIMIT 50`)
      : Promise.resolve({ rows: [] }),
  ]);
  const interestsInUse: Record<string, string[]> = {};
  for (const row of interests.rows as Array<{ kind: string; value: string }>) {
    (interestsInUse[row.kind] ??= []).push(row.value);
  }
  return {
    opportunityStages: opportunityStageEnum.enumValues,
    activeOpportunityStages: ["cold_lead", "warm_lead", "in_conversation", "convince", "probable_renewal", "verbal_confirmation"],
    opportunityStatuses: opportunityStatusEnum.enumValues,
    lossTypes: opportunityLossTypeEnum.enumValues,
    opportunityTypes: opportunityTypeEnum.enumValues,
    loanOrGrant: loanOrGrantEnum.enumValues,
    disbursementModels: disbursementModelEnum.enumValues,
    purposes: intendedUsageEnum.enumValues,
    funds: fundEnum.enumValues,
    priority: priorityEnum.enumValues,
    capacity: capacityRatingEnum.enumValues,
    enthusiasm: enthusiasmEnum.enumValues,
    connectionStatus: connectionStatusEnum.enumValues,
    organizationEntityTypes: entityTypeEnum.enumValues,
    taskStatuses: taskStatusEnum.enumValues,
    taskKinds: taskKindEnum.enumValues,
    interactionKinds: interactionKindEnum.enumValues,
    fundableProjects: projects.map((p) => ({ id: p.id, name: p.name, active: p.active })),
    interestsInUse,
    regions: regions.rows,
  };
}

export async function callChiefLookup(name: ChiefLookupName, args: unknown, viewer: ChiefViewer) {
  switch (name) {
    case "search_records": return searchRecords(viewer, args as z.infer<typeof chiefLookupSchemas.search_records>);
    case "get_opportunity": return getOpportunity(viewer, args as { id: string });
    case "list_opportunities": return listOpportunities(viewer, args as z.infer<typeof chiefLookupSchemas.list_opportunities>);
    case "list_expected_payments": return listExpectedPayments(viewer, args as z.infer<typeof chiefLookupSchemas.list_expected_payments>);
    case "list_action_items": return listActionItems(viewer, args as z.infer<typeof chiefLookupSchemas.list_action_items>);
    case "list_team_members": return listTeamMembers(viewer);
    case "list_lookups": return listLookups(viewer, args as { regionSearch?: string });
  }
}
