import type { Request } from "express";
import { db } from "@workspace/db";
import { households,interactions,organizations,people,tasks,users, meetingNotes, calendarEvents } from "@workspace/db/schema";
import { and,eq,inArray,isNull } from "drizzle-orm";
import { CreateTaskBody, UpdateTaskBody, CreateInteractionBody, UpdateInteractionBody } from "@workspace/api-zod";
import { getAppUser, setAppUser } from "./appRequest";
import { diffChanges, recordAudit } from "./audit";
import { newId } from "./helpers";
import { canSeeIdentity,getViewer } from "./identityVisibility";
import { resolveMeetingOwner } from "./meetingTaskOwnership";

export type MutationOrigin = "ui" | "chief-of-staff";
export class ActivityMutationError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly errorCode?: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** Connector edits use the same clearing/removal semantics as the UI.
 * Retain bounded payload limits; no user-supplied route/method/SQL.
 */
export function guardConnectorEdit(body: Record<string, unknown>, before?: Record<string, unknown>) {
  if (!Object.keys(body).length) throw new ActivityMutationError(400, "Empty edits are not permitted.");
  const withinLimits = (value: unknown, depth: number): boolean => {
    if (typeof value === "string") return value.length <= 40_000;
    if (Array.isArray(value)) {
      // Id lists stay short strings; plan rows (replace_* tools) are bounded objects.
      return value.length <= 100 && value.every(v =>
        typeof v === "string" ? v.length <= 300
          : depth === 0 && v !== null && typeof v === "object" && !Array.isArray(v) && withinLimits(v, depth + 1));
    }
    if (value !== null && typeof value === "object") {
      return depth <= 1 && Object.values(value).every(v => v !== undefined && withinLimits(v, depth + 1));
    }
    return true;
  };
  for (const value of Object.values(body)) {
    if (value === undefined || !withinLimits(value, 0)) {
      throw new ActivityMutationError(400, "An edit value exceeds the connector limits.");
    }
  }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
/** A connector cannot bypass the UI's visible/active pickers by guessing IDs. */
export async function requireVisibleReferences(tx:Tx,req:Request,body:Record<string,unknown>) {
  const ids=(keys:string[])=>[...new Set(keys.flatMap(key=>{
    const value=body[key];return typeof value==="string"?[value]:Array.isArray(value)?value.filter((v):v is string=>typeof v==="string"):[];
  }))];
  for(const [table,keys] of [[people,["personIds","personId","assistantPersonId"]],
    [organizations,["organizationIds","organizationId","parentOrganizationId","outreachOrganizationId"]]] as const) {
    const wanted=ids([...keys]);if(!wanted.length)continue;
    const rows=await tx.select().from(table).where(and(inArray(table.id,wanted),isNull(table.archivedAt)));
    if(rows.length!==wanted.length || rows.some(row=>!canSeeIdentity(row,getViewer(req))))
      throw new ActivityMutationError(404,"A linked identity is missing, archived or not visible.");
  }
  for(const [table,keys] of [[users,["ownerUserId","assigneeUserId","mentionUserIds","travelerUserId"]],
    [households,["householdIds","householdId"]]] as const) {
    const wanted=ids([...keys]);if(!wanted.length)continue;
    const rows=await tx.select({id:table.id}).from(table).where(and(inArray(table.id,wanted),isNull(table.archivedAt)));
    if(rows.length!==wanted.length)throw new ActivityMutationError(404,"A linked record is missing or archived.");
  }
}
export async function requireMutationActor(tx: Tx, req: Request, origin: MutationOrigin) {
  const user = getAppUser(req);
  if (!user) throw new ActivityMutationError(401, "Authentication required.");
  // Revalidate access on every machine mutation, not just the cached resolver.
  if (origin === "chief-of-staff") {
    const [active] = await tx.select({id:users.id,email:users.email,role:users.role,archivedAt:users.archivedAt})
      .from(users).where(and(eq(users.id, user.id), isNull(users.archivedAt)));
    if (!active || !["admin", "team_member", "finance"].includes(active.role)) {
      throw new ActivityMutationError(403, "Your CRM account is unavailable for this connector.");
    }
    setAppUser(req,{...user,...active});
    return getAppUser(req)!;
  }
  return user;
}
export async function auditActivityMutation(tx: Tx, req: Request, origin: MutationOrigin, entityType: string,
  before: Record<string, unknown> | undefined, row: Record<string, unknown>, action?: "archive"|"unarchive",
  toolName?:string, extraMetadata?: Record<string, unknown>) {
  const changes = diffChanges(before, row, Object.keys(row).filter(k => !["updatedAt", "createdAt"].includes(k)));
  await recordAudit(tx, req, {
    action: action ?? (before ? "update" : "create"), entityType, entityId: String(row.id),
    summary: `${action==="archive"?"Archived":action==="unarchive"?"Restored":before ? "Updated" : "Created"} ${entityType}${origin === "chief-of-staff" ? " through chief-of-staff connector" : ""}`,
    changes, metadata: {
      source: origin,
      tool: origin === "chief-of-staff" ? toolName ?? `${action==="archive"?"archive":action==="unarchive"?"restore":before ? "update" : "create"}_${entityType === "task" ? "action_item" : entityType === "interaction" ? "logged_contact" : entityType}` : null,
      ...extraMetadata,
    },
  });
}

/** Shared by the session UI and MCP; mutation + field-level history are atomic. */
export async function saveActivityTask(req: Request, input: unknown, id?: string, origin: MutationOrigin = "ui") {
  return db.transaction(tx => saveActivityTaskInTransaction(tx, req, input, id, origin));
}

export async function saveActivityTaskInTransaction(tx: Tx, req: Request, input: unknown, id?: string, origin: MutationOrigin = "ui", assignmentNeedsReview = false) {
  const body = id ? UpdateTaskBody.parse(input) : CreateTaskBody.parse(input);
    const user = await requireMutationActor(tx, req, origin);
    if (user.role === "read_only") throw new ActivityMutationError(403, "This CRM account has read-only access.");
    const before = id ? (await tx.select().from(tasks).where(eq(tasks.id, id)).for("update"))[0] : undefined;
    if (id && !before) throw new ActivityMutationError(404, "Task not found.");
    if (origin === "chief-of-staff") {guardConnectorEdit(body, before); await requireVisibleReferences(tx,req,body);}
    const completedAt = body.status === "done"
      ? (before?.status === "done" ? before.completedAt : new Date())
      : body.status ? null : before?.completedAt ?? null;
    const sourceMeetingNoteId = "sourceMeetingNoteId" in body && typeof body.sourceMeetingNoteId === "string" ? body.sourceMeetingNoteId : before?.sourceMeetingNoteId;
    if (sourceMeetingNoteId && !before) {
      const [source] = await tx.select({ note: meetingNotes, event: calendarEvents }).from(meetingNotes)
        .leftJoin(calendarEvents, eq(calendarEvents.id, meetingNotes.calendarEventId))
        .where(eq(meetingNotes.id, sourceMeetingNoteId));
      if (!source || (source.event?.isPrivate && source.event.calendarUserId !== user.id))
        throw new ActivityMutationError(404, "Source meeting is not available.");
    }
    const owner = sourceMeetingNoteId ? await resolveMeetingOwner(tx,
      body.assigneeUserId !== undefined ? body.assigneeUserId : before?.assigneeUserId) : null;
    if (id && body.assigneeUserId === null && !sourceMeetingNoteId) {
      throw new ActivityMutationError(400, "A task owner cannot be cleared.");
    }
    const ownership = owner ? {
      assigneeUserId: owner.user.id,
      assignmentNeedsReview: assignmentNeedsReview || owner.assignmentNeedsReview ||
        (body.assigneeUserId === undefined && !!before?.assignmentNeedsReview),
    } : {
      // Every non-meeting task is owned by its creator unless the caller
      // explicitly selected another owner. Updates retain the existing owner.
      assigneeUserId: body.assigneeUserId ?? before?.assigneeUserId ?? user.id,
    };
    const [row] = id
      ? await tx.update(tasks).set({ ...body, ...ownership, completedAt, updatedAt: new Date() }).where(eq(tasks.id, id)).returning()
      : await tx.insert(tasks).values({ ...CreateTaskBody.parse(body), ...ownership, id: newId(), createdByUserId: user.id, completedAt }).returning();
    await auditActivityMutation(tx, req, origin, "task", before, row);
    return row;
}

export async function saveActivityInteraction(req: Request, input: unknown, id?: string, origin: MutationOrigin = "ui") {
  const body = id ? UpdateInteractionBody.parse(input) : CreateInteractionBody.parse(input);
  return db.transaction(async tx => {
    await requireMutationActor(tx, req, origin);
    const before = id ? (await tx.select().from(interactions).where(eq(interactions.id, id)).for("update"))[0] : undefined;
    if (id && (!before || (origin === "chief-of-staff" && before.archivedAt))) throw new ActivityMutationError(404, "Contact not found.");
    if (origin === "chief-of-staff") {guardConnectorEdit(body, before); await requireVisibleReferences(tx,req,body);}
    const { occurredAt, ...rest } = body;
    const [row] = id
      ? await tx.update(interactions).set({ ...rest, ...(occurredAt !== undefined ? { occurredAt: new Date(occurredAt) } : {}), updatedAt: new Date() }).where(eq(interactions.id, id)).returning()
      : await tx.insert(interactions).values({ ...CreateInteractionBody.parse(body), id: newId(), occurredAt: new Date(occurredAt!) }).returning();
    await auditActivityMutation(tx, req, origin, "interaction", before, row);
    return row;
  });
}
