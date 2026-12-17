import type { Request } from "express";
import { z } from "zod";
import { CreateTaskBody, UpdateTaskBody, CreateInteractionBody, UpdateInteractionBody, CreateMeetingNoteBody, UpdateMeetingNoteBody } from "@workspace/api-zod";
import { ActivityMutationError, guardConnectorEdit, requireMutationActor, saveActivityInteraction, saveActivityTask } from "./activityMutations";
import { db } from "@workspace/db";
import {
  addresses,
  conferenceEvents,
  conferenceTypes,
  connectorRequestDeduplication,
  emails,
  households,
  interactions,
  meetingNotes,
  notes,
  opportunitiesAndPledges,
  organizations,
  people,
  peopleEntityRoles,
  phoneNumbers,
  pledgeAllocations,
  pledgeExpectedPayments,
  tasks,
  tripPlans,
} from "@workspace/db/schema";
import { and, eq, gt } from "drizzle-orm";
import { setAppUser } from "./appRequest";
import { type ChiefViewer } from "./chiefOfStaffRead";
import { inputSchema } from "./chiefOfStaffSchemas";
import { createMeetingNoteCommand, updateMeetingNoteCommand } from "../routes/meetingNotes";
import { invokeChiefCommand } from "./chiefCommand";
import { identityCommands,identitySchemas } from "./chiefIdentityCommands";
import { archiveCommands,archiveSchemas } from "./chiefArchiveCommands";
import { travelCommands,travelSchemas } from "./chiefTravelCommands";
import { contactCommands,contactOwnerLink,contactSchemas } from "./chiefContactCommands";
import { opportunityCommands,opportunitySchemas } from "./chiefOpportunityCommands";
import { NOTE_HOUSEHOLD_DESCRIPTIONS,noteHouseholdCommands,noteHouseholdSchemas } from "./chiefNoteHouseholdCommands";
import { getAppUser } from "./appRequest";
import { logger } from "./logger";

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
      logger.warn("connector_request_deduplication is not available; requestId retries are temporarily ignored.");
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
      logger.warn("connector_request_deduplication is not available; requestId retries are temporarily ignored.");
    }
  }
}

type ChiefResult = Record<string, unknown> | Array<Record<string, unknown>>;

async function reloadConnectorResult(entityType: string, entityId: string): Promise<ChiefResult | undefined> {
  switch (entityType) {
    case "person": return (await db.select().from(people).where(eq(people.id, entityId)).limit(1))[0];
    case "organization": return (await db.select().from(organizations).where(eq(organizations.id, entityId)).limit(1))[0];
    case "affiliation": return (await db.select().from(peopleEntityRoles).where(eq(peopleEntityRoles.id, entityId)).limit(1))[0];
    case "email": return (await db.select().from(emails).where(eq(emails.id, entityId)).limit(1))[0];
    case "phone_number": return (await db.select().from(phoneNumbers).where(eq(phoneNumbers.id, entityId)).limit(1))[0];
    case "address": return (await db.select().from(addresses).where(eq(addresses.id, entityId)).limit(1))[0];
    case "task": return (await db.select().from(tasks).where(eq(tasks.id, entityId)).limit(1))[0];
    case "interaction": return (await db.select().from(interactions).where(eq(interactions.id, entityId)).limit(1))[0];
    case "meeting_note": return (await db.select().from(meetingNotes).where(eq(meetingNotes.id, entityId)).limit(1))[0];
    case "opportunity":
    case "pledge": return (await db.select().from(opportunitiesAndPledges).where(eq(opportunitiesAndPledges.id, entityId)).limit(1))[0];
    case "pledge_allocation": return (await db.select().from(pledgeAllocations).where(eq(pledgeAllocations.id, entityId)).limit(1))[0];
    case "pledge_expected_payment": return (await db.select().from(pledgeExpectedPayments).where(eq(pledgeExpectedPayments.id, entityId)).limit(1))[0];
    case "pledge_allocation_plan":
      return db.select().from(pledgeAllocations)
        .where(eq(pledgeAllocations.pledgeOrOpportunityId, entityId)) as Promise<Array<Record<string, unknown>>>;
    case "pledge_expected_payment_plan":
      return db.select().from(pledgeExpectedPayments)
        .where(eq(pledgeExpectedPayments.pledgeOrOpportunityId, entityId)) as Promise<Array<Record<string, unknown>>>;
    case "note": return (await db.select().from(notes).where(eq(notes.id, entityId)).limit(1))[0];
    case "household": return (await db.select().from(households).where(eq(households.id, entityId)).limit(1))[0];
    case "trip": return (await db.select().from(tripPlans).where(eq(tripPlans.id, entityId)).limit(1))[0];
    case "conference_event": return (await db.select().from(conferenceEvents).where(eq(conferenceEvents.id, entityId)).limit(1))[0];
    case "conference_type": return (await db.select().from(conferenceTypes).where(eq(conferenceTypes.id, entityId)).limit(1))[0];
    default: return undefined;
  }
}

function publicConnectorResult(result: ChiefResult): ChiefResult {
  const redact = (row: Record<string, unknown>) => {
    const { quickbooksCustomerId: _privateSourceReference, ...publicRecord } = row;
    return publicRecord;
  };
  return Array.isArray(result) ? result.map(redact) : redact(result);
}

function resultEntityId(
  result: ChiefResult,
  parsed: { fields?: Record<string, unknown> },
): string | undefined {
  if (!Array.isArray(result)) return typeof result.id === "string" ? result.id : undefined;
  const parentId = parsed.fields?.pledgeOrOpportunityId;
  return typeof parentId === "string" ? parentId : undefined;
}

function chiefWriteResponse(
  result: ChiefResult,
  entityType: string,
  entityId: string,
  command: { collection: string; page: string } | undefined,
  contactLink?: string,
  replayed = false,
) {
  const publicRecord = publicConnectorResult(result);
  const primary = Array.isArray(publicRecord) ? publicRecord[0] : publicRecord;
  const derivedContactLink = contactLink;
  return {
    id: entityId,
    link: derivedContactLink ?? `/api/${command?.collection ?? entityType}s/${encodeURIComponent(entityId)}`,
    appLink: derivedContactLink ?? (command
      ? (["trip", "conference_event", "conference_type", "note"].includes(entityType)
        ? `/${command.page}`
        : `/${command.page}/${encodeURIComponent(String(entityType === "affiliation" && primary && "personId" in primary ? primary.personId : entityId))}`)
      : entityType === "meeting_note" ? `/meetings/notes/${encodeURIComponent(entityId)}` : "/feed"),
    historyLink: `/audit-log?entityType=${entityType}&entityId=${encodeURIComponent(entityId)}`,
    record: publicRecord,
    history: { entityType, entityId, source: "chief-of-staff", ...(replayed ? { replayed: true } : {}) },
  };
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
  ...noteHouseholdSchemas,
};
export type ChiefWriteName = keyof typeof chiefWriteSchemas;
export const CHIEF_WRITE_TOOLS = Object.entries(chiefWriteSchemas).map(([name, schema]) => ({
  name,
  description: Object.hasOwn(noteHouseholdCommands,name)
    ? NOTE_HOUSEHOLD_DESCRIPTIONS[name as keyof typeof noteHouseholdCommands]
    : name.endsWith("action_item")
    ? "Create/edit one CRM task. Status open/waiting/done/cancelled supports completion, reopening and reversible cancellation. Every open task needs an owner; if you leave it out, the creator owns it. History records you as the editor."
    : name.endsWith("meeting_note")
      ? "Create/edit a text meeting-note document with the app's link and calendar privacy rules. A typed note must link at least one CRM person, organization or household that qualifies under the meetings rule. No source uploads or transcript processing."
      : Object.hasOwn(archiveCommands,name)
        ? "Reversibly archive one visible CRM record, or restore it with the app's existing administrator permission. Data is retained; never hard delete. History records you as the editor."
        : Object.hasOwn(travelCommands,name)
          ? "Create/edit one trip, annual conference edition or conference type using the app's own rules. Trip archive is reversible; restore and type administration retain the CRM's admin-only permissions. No deletion. Normal calendar-refresh/research scheduling follows a successful save."
          : Object.hasOwn(contactCommands,name)
            ? "Create/edit one email address, phone number or postal address for a visible active person, organization or household. No deletion, ownership transfer, consent or payment-intermediary changes. Email preference/history handling follows the same app command and commits with connector audit history."
            : Object.hasOwn(opportunityCommands,name)
              ? "Create/edit one opportunity, pledge lifecycle step, expected payment, or allocation through the CRM's derived-field, freeze, permission, and audit rules. Mark lost or dormant with update_opportunity: lossType, actualCompletionDate and lossReason; reopen by setting lossType to null. A commitment's evidence level (verbal: date and who heard it; informal_written: a link to the email or message; formal_agreement: the signed agreement, which becomes the grant letter) is separate from its path (gift or pledge): record_verbal_commitment takes it as evidence, and add_commitment_evidence moves a commitment up a level, keeping the earlier evidence as history. No gifts, payments, write-offs or deletion."
            : Object.hasOwn(identityCommands,name)
        ? "Create/edit one visible CRM identity or organization affiliation, using the app's own rules and atomic connector history. Creating a person or organization whose email or website already exists returns the existing record (409) unless confirmDistinct is set. Only admins and the record owner can change the anonymous flag. No deletion, consent or QBO edits; use the household tools for household membership."
        : "Create/edit one manually logged contact (interaction). History records you as the editor.",
  inputSchema: {
    ...inputSchema(schema),
    properties: {
      ...((inputSchema(schema).properties as Record<string, unknown> | undefined) ?? {}),
      requestId: { type: "string", minLength: 1, maxLength: 100, description: "Stable id for retrying this create or replacement." },
    },
  },
  annotations: { readOnlyHint: false, destructiveHint: name.startsWith("archive_") || name === "remove_household_member", idempotentHint: false, openWorldHint: false },
}));

export async function writeChiefOfStaffTool(name: ChiefWriteName, raw: unknown, viewer: ChiefViewer) {
  const rawObject = z.object({ requestId: connectorRequestId.optional() }).passthrough().parse(raw);
  const { requestId, ...rawWithoutRequestId } = rawObject;
  const parsed = chiefWriteSchemas[name].parse(rawWithoutRequestId);
  // Reject destructive shapes before even resolving the principal.
  if("fields" in parsed) guardConnectorEdit(parsed.fields);
  const req = {} as Request;
  setAppUser(req, viewer as Parameters<typeof setAppUser>[1]);
  // Refresh role/privacy before pre-validation too; individual commands check
  // again inside their mutation transaction so a cached role cannot elevate.
  await db.transaction(tx=>requireMutationActor(tx,req,"chief-of-staff"));
  const isCreateOrReplace = name.startsWith("create_") || name.startsWith("replace_");
  const recordId = "id" in parsed ? parsed.id : undefined;
  req.params = recordId ? { id: recordId } : {};
  // Tools without a fields object pass their own arguments (minus the record id).
  const { id: _recordId, ...topLevelArgs } = parsed as Record<string, unknown>;
  req.body = "fields" in parsed?parsed.fields:topLevelArgs;
  req.query = {};
  const identityCommand=Object.hasOwn(identityCommands,name)?identityCommands[name as keyof typeof identityCommands]:
    Object.hasOwn(archiveCommands,name)?archiveCommands[name as keyof typeof archiveCommands]:
    Object.hasOwn(travelCommands,name)?travelCommands[name as keyof typeof travelCommands]:
    Object.hasOwn(contactCommands,name)?contactCommands[name as keyof typeof contactCommands]:
    Object.hasOwn(noteHouseholdCommands,name)?noteHouseholdCommands[name as keyof typeof noteHouseholdCommands]:undefined;
  const opportunityCommand=Object.hasOwn(opportunityCommands,name)
    ? opportunityCommands[name as keyof typeof opportunityCommands]
    : undefined;
  const entityType = identityCommand?.entityType ?? opportunityCommand?.entityType ??
    (name.endsWith("meeting_note") ? "meeting_note" : name.endsWith("action_item") ? "task" : "interaction");
  const actor = getAppUser(req);
  const command = identityCommand ?? opportunityCommand;
  if (requestId && isCreateOrReplace && actor) {
    const prior = await findPriorConnectorResult(actor.id, entityType, requestId);
    if (prior) {
      const priorRecord = await reloadConnectorResult(entityType, prior.entityId);
      if (!priorRecord) {
        throw new ActivityMutationError(404, "The record created by this request no longer exists.");
      }
      const priorContactLink = Object.hasOwn(contactCommands, name)
        ? contactOwnerLink(Array.isArray(priorRecord) ? priorRecord[0]! : priorRecord)
        : undefined;
      return chiefWriteResponse(
        priorRecord,
        entityType,
        prior.entityId,
        command,
        priorContactLink,
        true,
      );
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
  const entityId = resultEntityId(record, parsed as { fields?: Record<string, unknown> });
  if (!entityId) throw new Error("Create command did not return a stable entity id.");
  if (requestId && isCreateOrReplace && actor) {
    await rememberConnectorResult(actor.id, entityType, requestId, entityId);
  }
  const contactLink = Object.hasOwn(contactCommands, name)
    ? contactOwnerLink(Array.isArray(record) ? record[0]! : record)
    : undefined;
  return chiefWriteResponse(record, entityType, entityId, command, contactLink);
}
