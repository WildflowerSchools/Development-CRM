import { z } from "zod";
import type { IRouter, Request } from "express";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import {
  ApplyMeetingNextStepsBody,
  CloseAwardBody,
  DeduplicateOpportunitiesAndPledgesBody,
  DismissPotentialDuplicateBody,
  GetDashboardSummaryQueryParams,
  MergeGiftsAndPaymentsBody,
  MergeOrganizationsBody,
  MergePeopleBody,
  RecordSignedPledgeBody,
  RevertPledgeToOpportunityBody,
} from "@workspace/api-zod";
import { ActivityMutationError, requireMutationActor } from "./activityMutations";
import { setAppUser } from "./appRequest";
import { invokeAppRoute } from "./chiefAppReads";
import { inputSchema } from "./chiefOfStaffSchemas";
import { noteVisible, type ChiefViewer } from "./chiefOfStaffRead";
import type { ChiefMcpRole } from "./chiefOfStaffPrincipal";
import opportunitiesRouter from "../routes/opportunitiesAndPledges";
import commitmentsRouter from "../routes/opportunityCommitments";
import recordActionsRouter from "../routes/fundraisingRecordActions";
import peopleRouter from "../routes/people";
import organizationsRouter from "../routes/organizations";
import giftsRouter from "../routes/giftsAndPayments";
import duplicatesRouter from "../routes/potentialDuplicates";
import meetingNotesRouter from "../routes/meetingNotes";
import analyticsRouter from "../routes/analytics";

const id = z.string().trim().min(1).max(300);

type Action = {
  /** Who sees the tool. The screen route's own permission check still applies. */
  roles: readonly ChiefMcpRole[];
  write: boolean;
  destructive?: boolean;
  description: string;
  schema: z.ZodTypeAny;
  router: IRouter;
  method: "get" | "post";
  path: string;
  /** Meeting-note tools are limited to notes the caller wrote or attended. */
  meetingNote?: boolean;
  input: (args: any) => { params?: Record<string, string>; query?: Record<string, unknown>; body?: unknown };
};

const everyone = ["admin", "team_member", "finance"] as const;
const finance = ["admin", "finance"] as const;
const admins = ["admin"] as const;

export const CHIEF_ACTIONS = {
  record_signed_pledge: {
    roles: everyone, write: true, router: commitmentsRouter, method: "post",
    path: "/opportunities-and-pledges/:id/record-signed-pledge",
    description: "Record a signed written pledge in one step: grant letter link (e.g. a Google Drive URL) and filename, amount, date, allocations and expected payments. The same rules as the pledge screen apply (totals must balance and every allocation needs a fund, entityId).",
    schema: z.object({ id, fields: RecordSignedPledgeBody.strict() }).strict(),
    input: (a) => ({ params: { id: a.id }, body: a.fields }),
  },
  close_award: {
    roles: finance, write: true, router: opportunitiesRouter, method: "post",
    path: "/opportunities-and-pledges/:id/close-award",
    description: "Finance: close a cost-reimbursement award with a date and reason.",
    schema: z.object({ id, fields: CloseAwardBody.strict() }).strict(),
    input: (a) => ({ params: { id: a.id }, body: a.fields }),
  },
  reopen_award: {
    roles: finance, write: true, router: opportunitiesRouter, method: "post",
    path: "/opportunities-and-pledges/:id/reopen-award",
    description: "Finance: reopen a closed cost-reimbursement award.",
    schema: z.object({ id }).strict(),
    input: (a) => ({ params: { id: a.id }, body: {} }),
  },
  revert_to_opportunity: {
    roles: admins, write: true, router: recordActionsRouter, method: "post",
    path: "/opportunities-and-pledges/:id/revert-to-opportunity",
    description: "Admin: turn a pledge back into an open opportunity (for a commitment recorded by mistake), with stage, projected close date and reason.",
    schema: z.object({ id, fields: RevertPledgeToOpportunityBody.strict() }).strict(),
    input: (a) => ({ params: { id: a.id }, body: a.fields }),
  },
  find_duplicates: {
    roles: admins, write: false, router: duplicatesRouter, method: "get", path: "/potential-duplicates",
    description: "Admin: likely duplicate people or organizations, the same list as the cleanup screen, with a suggested merge for each pair.",
    schema: z.object({ type: z.enum(["person", "organization"]), limit: z.number().int().min(1).max(100).default(25) }).strict(),
    input: (a) => ({ query: { type: a.type, limit: a.limit } }),
  },
  dismiss_duplicate: {
    roles: admins, write: true, router: duplicatesRouter, method: "post", path: "/potential-duplicates/dismiss",
    description: "Admin: mark a suggested duplicate pair as not duplicates so it stops appearing.",
    schema: z.object({ fields: DismissPotentialDuplicateBody.strict() }).strict(),
    input: (a) => ({ body: a.fields }),
  },
  merge_people: {
    roles: admins, write: true, destructive: true, router: peopleRouter, method: "post", path: "/people/merge",
    description: "Admin: merge duplicate people into one survivor (links move to the survivor; duplicates are removed). Not reversible: confirm the pair with the user first.",
    schema: z.object({ fields: MergePeopleBody.strict() }).strict(),
    input: (a) => ({ body: a.fields }),
  },
  merge_organizations: {
    roles: admins, write: true, destructive: true, router: organizationsRouter, method: "post", path: "/organizations/merge",
    description: "Admin: merge duplicate organizations into one survivor. Not reversible: confirm the pair with the user first.",
    schema: z.object({ fields: MergeOrganizationsBody.strict() }).strict(),
    input: (a) => ({ body: a.fields }),
  },
  merge_opportunities: {
    roles: admins, write: true, destructive: true, router: opportunitiesRouter, method: "post", path: "/opportunities-and-pledges/deduplicate",
    description: "Admin: archive true duplicate opportunities into one survivor. Donor, amount and money model must agree.",
    schema: z.object({ fields: DeduplicateOpportunitiesAndPledgesBody.strict() }).strict(),
    input: (a) => ({ body: a.fields }),
  },
  merge_gifts: {
    roles: admins, write: true, destructive: true, router: giftsRouter, method: "post", path: "/gifts-and-payments/merge",
    description: "Admin: merge duplicate gift records into one survivor (allocations roll up). Amounts must match the app's rules.",
    schema: z.object({ fields: MergeGiftsAndPaymentsBody.strict() }).strict(),
    input: (a) => ({ body: a.fields }),
  },
  get_meeting_note: {
    roles: everyone, write: false, router: meetingNotesRouter, method: "get", path: "/meeting-notes/:id", meetingNote: true,
    description: "One meeting note you wrote or attended: summary, staff notes, attendees, links and proposed next steps.",
    schema: z.object({ id }).strict(),
    input: (a) => ({ params: { id: a.id } }),
  },
  generate_meeting_next_steps: {
    roles: everyone, write: false, router: meetingNotesRouter, method: "post", path: "/meeting-notes/:id/generate-next-steps", meetingNote: true,
    description: "Propose next steps for a meeting note (tasks with owners, profile updates, a follow-up draft). Saves nothing; review with the user, then apply_meeting_next_steps.",
    schema: z.object({ id }).strict(),
    input: (a) => ({ params: { id: a.id }, body: {} }),
  },
  apply_meeting_next_steps: {
    roles: everyone, write: true, router: meetingNotesRouter, method: "post", path: "/meeting-notes/:id/apply-next-steps", meetingNote: true,
    description: "Apply reviewed next steps to a meeting note (each needs an id, title and active owner; reuse the proposals from generate_meeting_next_steps): creates the tasks, applies profile updates and saves any follow-up draft on the note. Never sends email.",
    schema: z.object({ id, fields: ApplyMeetingNextStepsBody.strict() }).strict(),
    input: (a) => ({ params: { id: a.id }, body: a.fields }),
  },
  draft_follow_up: {
    roles: everyone, write: false, router: meetingNotesRouter, method: "post", path: "/meeting-notes/:id/draft-follow-up", meetingNote: true,
    description: "Draft a follow-up email for a meeting note, with suggested recipients. Returns text only; nothing is saved or sent.",
    schema: z.object({ id }).strict(),
    input: (a) => ({ params: { id: a.id }, body: {} }),
  },
  goal_summary: {
    roles: everyone, write: false, router: analyticsRouter, method: "get", path: "/dashboard-summary",
    description: "The Dashboard's numbers: this and next fiscal year's raised, committed and pipeline totals against goal, and the worklist counts. Optionally scoped to entity ids.",
    schema: z.object({ entityIds: GetDashboardSummaryQueryParams.shape.entityIds }).strict(),
    input: (a) => ({ query: a.entityIds ? { entityIds: a.entityIds } : {} }),
  },
} satisfies Record<string, Action>;

export type ChiefActionName = keyof typeof CHIEF_ACTIONS;
export const chiefActionSchemas = Object.fromEntries(
  Object.entries(CHIEF_ACTIONS).map(([name, action]) => [name, action.schema]),
) as unknown as Record<ChiefActionName, z.ZodTypeAny>;

export function chiefActionToolsForRole(role: ChiefMcpRole) {
  return (Object.entries(CHIEF_ACTIONS) as Array<[ChiefActionName, Action]>)
    .filter(([, action]) => action.roles.includes(role))
    .map(([name, action]) => ({
      name,
      description: action.description,
      inputSchema: action.write
        ? {
          ...inputSchema(action.schema),
          properties: {
            ...((inputSchema(action.schema).properties as Record<string, unknown> | undefined) ?? {}),
            requestId: { type: "string", minLength: 1, maxLength: 100, description: "Accepted for consistency; these actions are guarded by the app's own state checks." },
          },
        }
        : inputSchema(action.schema),
      annotations: {
        readOnlyHint: !action.write, destructiveHint: !!action.destructive,
        idempotentHint: !action.write, openWorldHint: false,
      },
    }));
}

async function requireVisibleMeetingNote(noteId: string, viewer: ChiefViewer) {
  const rows = await db.execute(sql`SELECT 1 FROM meeting_notes m WHERE m.id = ${noteId} AND ${noteVisible("m", viewer)} LIMIT 1`);
  if (!rows.rows.length) throw new ActivityMutationError(404, "Meeting note not found, or you did not write or attend it.");
}

export async function callChiefAction(name: ChiefActionName, args: Record<string, unknown>, viewer: ChiefViewer) {
  const action = CHIEF_ACTIONS[name] as Action;
  if (!action.roles.includes(viewer.role as ChiefMcpRole)) {
    throw new ActivityMutationError(403, "Your CRM role cannot use this tool.");
  }
  if (action.write) {
    // Re-read the caller's role and active state for every write.
    const req = {} as Request;
    setAppUser(req, viewer as Parameters<typeof setAppUser>[1]);
    const actor = await db.transaction((tx) => requireMutationActor(tx, req, "chief-of-staff"));
    if (!action.roles.includes(actor.role as ChiefMcpRole)) {
      throw new ActivityMutationError(403, "Your CRM role cannot use this tool.");
    }
    viewer = { ...viewer, role: actor.role };
  }
  if (action.meetingNote) await requireVisibleMeetingNote(String(args.id), viewer);
  const { requestId: _requestId, ...toolArgs } = args;
  const result = await invokeAppRoute(action.router, action.method, action.path, viewer, {
    ...action.input(toolArgs),
    ...(action.write ? { tool: name } : {}),
  });
  if (Array.isArray(result)) return { rows: result };
  return (result ?? { ok: true }) as Record<string, unknown>;
}
