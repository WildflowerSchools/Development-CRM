import type { Request } from "express";
import { z } from "zod";
import { CreateTaskBody, UpdateTaskBody, CreateInteractionBody, UpdateInteractionBody, CreateMeetingNoteBody, UpdateMeetingNoteBody } from "@workspace/api-zod";
import { ActivityMutationError, guardConnectorEdit, requireMutationActor, saveActivityInteraction, saveActivityTask } from "./activityMutations";
import { db } from "@workspace/db";
import { connectorRequestDeduplication } from "@workspace/db/schema";
import { and, eq, gt } from "drizzle-orm";
import { setAppUser } from "./appRequest";
import { resolveViewer, type ChiefViewer } from "./chiefOfStaffRead";
import { inputSchema } from "./chiefOfStaffSchemas";
import { createMeetingNoteCommand, updateMeetingNoteCommand } from "../routes/meetingNotes";
import { invokeChiefCommand } from "./chiefCommand";
import { identityCommands,identitySchemas } from "./chiefIdentityCommands";
import { archiveCommands,archiveSchemas } from "./chiefArchiveCommands";
import { travelCommands,travelSchemas } from "./chiefTravelCommands";
import { contactCommands,contactOwnerLink,contactSchemas } from "./chiefContactCommands";
import { opportunityCommands,opportunitySchemas } from "./chiefOpportunityCommands";
import { getAppUser } from "./appRequest";

const id = z.string().trim().min(1).max(300);
const connectorRequestId = z.string().trim().min(1).max(100);
let requestDeduplicationUnavailableLogged = false;

function isMissingDeduplicationTable(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    "code" in error && (error as { code?: string }).code === "42P01";
}

async function findPriorConnectorResult(actorUserId: string, entityType: string, requestId: string) {
  try {
    return (await db.select().from(connectorRequestDeduplication).where(and(
      eq(connectorRequestDeduplication.actorUserId, actorUserId),
      eq(connectorRequestDeduplication.entityType, entityType),
      eq(connectorRequestDeduplication.requestId, requestId),
      gt(connectorRequestDeduplication.createdAt, new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)),
    )).limit(1))[0];
  } catch (error) {
    if (!isMissingDeduplicationTable(error)) throw error;
    if (!requestDeduplicationUnavailableLogged) {
      requestDeduplicationUnavailableLogged = true;
      console.warn("connector_request_deduplication is not available; requestId retries are temporarily ignored.");
    }
    return undefined;
  }
}

async function rememberConnectorResult(actorUserId: string, entityType: string, requestId: string, entityId: string) {
  try {
    await db.insert(connectorRequestDeduplication).values({
      actorUserId, entityType, requestId, entityId,
    }).onConflictDoNothing();
  } catch (error) {
    if (!isMissingDeduplicationTable(error)) throw error;
    if (!requestDeduplicationUnavailableLogged) {
      requestDeduplicationUnavailableLogged = true;
      console.warn("connector_request_deduplication is not available; requestId retries are temporarily ignored.");
    }
  }
}
// Exact allowlist, derived from the same generated contract as the UI.
// Strict nested objects reject id/actor/source/archive/SQL/route injection.
export const chiefWriteSchemas = {
  create_action_item: z.object({ fields: CreateTaskBody.strict() }).strict(),
  update_action_item: z.object({ id, fields: UpdateTaskBody.strict() }).strict(),
  create_logged_contact: z.object({ fields: CreateInteractionBody.strict() }).strict(),
  update_logged_contact: z.object({ id, fields: UpdateInteractionBody.strict() }).strict(),
  create_meeting_note: z.object({ fields: CreateMeetingNoteBody.pick({
    summary:true,manualNotes:true,title:true,meetingDate:true,attendees:true,
    personIds:true,organizationIds:true,householdIds:true,calendarEventId:true,
  }).strict() }).strict(),
  update_meeting_note: z.object({ id, fields: UpdateMeetingNoteBody.pick({
    title:true,meetingDate:true,attendees:true,manualNotes:true,aiSummary:true,
    personIds:true,organizationIds:true,householdIds:true,
  }).strict() }).strict(),
  ...identitySchemas,
  ...archiveSchemas,
  ...travelSchemas,
  ...contactSchemas,
  ...opportunitySchemas,
};
export type ChiefWriteName = keyof typeof chiefWriteSchemas;
export const CHIEF_WRITE_TOOLS = Object.entries(chiefWriteSchemas).map(([name, schema]) => ({
  name,
  description: name.endsWith("action_item")
    ? "Create/edit one CRM task. Status open/waiting/done/cancelled supports completion, reopening and reversible cancellation. No field clearing or link removal. Audit history records Matt and connector."
    : name.endsWith("meeting_note")
      ? "Create/edit a text meeting-note document with the app's link and calendar privacy rules. No source uploads, transcript processing, action-item replacement, field clearing or removal of links."
      : Object.hasOwn(archiveCommands,name)
        ? "Reversibly archive one visible CRM record, or restore it with the app's existing administrator permission. Data is retained; never hard delete. Audit records Matt and connector."
        : Object.hasOwn(travelCommands,name)
          ? "Create/edit one trip, annual conference edition or conference type using the app's own rules. Trip archive is reversible; restore and type administration retain the CRM's admin-only permissions. No deletion or clearing. Normal calendar-refresh/research scheduling follows a successful save."
          : Object.hasOwn(contactCommands,name)
            ? "Create/edit one email address, phone number or postal address for a visible active person, organization or household. No deletion, clearing, ownership transfer, consent or payment-intermediary changes. Email preference/history handling follows the same app command and commits with connector audit history."
            : Object.hasOwn(opportunityCommands,name)
              ? "Create/edit one opportunity, pledge lifecycle step, expected payment, or allocation through the CRM's derived-field, freeze, permission, and audit rules. No gifts, payments, write-offs, award close/reopen, deletion, clearing, or link removal."
            : Object.hasOwn(identityCommands,name)
        ? "Create/edit one visible CRM identity or organization affiliation, using the app's own rules and atomic connector history. Priority/owner and board roles are supported; no deletion, field clearing, link removal, consent, QBO or household donor-routing edits."
        : "Create/edit one manually logged contact (interaction). No clearing or link removal. Audit history records Matt and connector.",
  inputSchema: {
    ...inputSchema(schema),
    properties: {
      ...((inputSchema(schema).properties as Record<string, unknown> | undefined) ?? {}),
      requestId: { type: "string", minLength: 1, maxLength: 100, description: "Stable id for retrying this create or replacement." },
    },
  },
  annotations: { readOnlyHint: false, destructiveHint: name.startsWith("archive_"), idempotentHint: false, openWorldHint: false },
}));

export async function writeChiefOfStaffTool(name: ChiefWriteName, raw: unknown, principal?: ChiefViewer) {
  const rawObject = z.object({ requestId: connectorRequestId.optional() }).passthrough().parse(raw);
  const { requestId, ...rawWithoutRequestId } = rawObject;
  const parsed = chiefWriteSchemas[name].parse(rawWithoutRequestId);
  // Reject destructive shapes before even resolving the principal.
  if("fields" in parsed) guardConnectorEdit(parsed.fields);
  const viewer = principal ?? await resolveViewer();
  const req = {} as Request;
  setAppUser(req, viewer as Parameters<typeof setAppUser>[1]);
  // Refresh role/privacy before pre-validation too; individual commands check
  // again inside their mutation transaction so a cached role cannot elevate.
  await db.transaction(tx=>requireMutationActor(tx,req,"chief-of-staff"));
  const isCreateOrReplace = name.startsWith("create_") || name.startsWith("replace_");
  const recordId = "id" in parsed ? parsed.id : undefined;
  req.params = recordId ? { id: recordId } : {};
  req.body = "fields" in parsed?parsed.fields:{};
  req.query = {};
  const identityCommand=Object.hasOwn(identityCommands,name)?identityCommands[name as keyof typeof identityCommands]:
    Object.hasOwn(archiveCommands,name)?archiveCommands[name as keyof typeof archiveCommands]:
    Object.hasOwn(travelCommands,name)?travelCommands[name as keyof typeof travelCommands]:
    Object.hasOwn(contactCommands,name)?contactCommands[name as keyof typeof contactCommands]:undefined;
  const opportunityCommand=Object.hasOwn(opportunityCommands,name)
    ? opportunityCommands[name as keyof typeof opportunityCommands]
    : undefined;
  const entityType = identityCommand?.entityType ?? opportunityCommand?.entityType ??
    (name.endsWith("meeting_note") ? "meeting_note" : name.endsWith("action_item") ? "task" : "interaction");
  const actor = getAppUser(req);
  if (requestId && isCreateOrReplace && actor) {
    const prior = await findPriorConnectorResult(actor.id, entityType, requestId);
    if (prior) {
      return {
        id: prior.entityId,
        link: `/api/${opportunityCommand?.collection ?? identityCommand?.collection ?? entityType}s/${encodeURIComponent(prior.entityId)}`,
        appLink: "/feed",
        historyLink: `/audit-log?entityType=${entityType}&entityId=${encodeURIComponent(prior.entityId)}`,
        record: { id: prior.entityId },
        history: { entityType, entityId: prior.entityId, source: "chief-of-staff", replayed: true },
      };
    }
  }
  const record = identityCommand
    ? await invokeChiefCommand(identityCommand.command,req)
    : opportunityCommand
    ? await invokeChiefCommand(opportunityCommand.command,req)
    : name.endsWith("meeting_note")
    ? await invokeChiefCommand(name === "create_meeting_note" ? createMeetingNoteCommand : updateMeetingNoteCommand, req)
    : name.endsWith("action_item")
    ? await saveActivityTask(req, req.body, recordId, "chief-of-staff")
    : await saveActivityInteraction(req, req.body, recordId, "chief-of-staff");
  if (!record) throw new ActivityMutationError(404, "Record not found.");
  if (requestId && isCreateOrReplace && actor) {
    await rememberConnectorResult(actor.id, entityType, requestId, String(record.id));
  }
  const {quickbooksCustomerId:_privateSourceReference,...publicRecord}=record as Record<string,unknown>;
  const contactLink=Object.hasOwn(contactCommands,name)?contactOwnerLink(publicRecord):undefined;
  // Return real session-protected record URLs and existing human screens.
  const command = identityCommand ?? opportunityCommand;
  return { id: record.id, link: contactLink ?? `/api/${command?.collection ?? (entityType === "meeting_note" ? "meeting-notes" : entityType === "task" ? "tasks" : "interactions")}/${encodeURIComponent(String(record.id))}`,
    appLink: contactLink ?? (command ? (["trip","conference_event","conference_type"].includes(entityType)?`/${command.page}`:`/${command.page}/${encodeURIComponent(String(entityType==="affiliation" && "personId" in record?record.personId:record.id))}`) : entityType === "meeting_note" ? `/meetings/notes/${encodeURIComponent(String(record.id))}` : "/feed"),
    historyLink: `/audit-log?entityType=${entityType}&entityId=${encodeURIComponent(String(record.id))}`,
    record:publicRecord, history: { entityType, entityId: record.id, source: "chief-of-staff" } };
}
