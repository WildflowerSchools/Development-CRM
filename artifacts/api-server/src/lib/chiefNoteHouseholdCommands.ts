import { z } from "zod";
import { db } from "@workspace/db";
import { people } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import {
  CreateNoteBody,
  UpdateNoteBody,
  CreateHouseholdBody,
  UpdateHouseholdBody,
} from "@workspace/api-zod";
import type { ChiefCommand } from "./chiefCommand";
import {
  archiveNoteCommand,
  createNoteCommand,
  updateNoteCommand,
} from "../routes/notes";
import {
  createHouseholdCommand,
  updateHouseholdCommand,
} from "../routes/households";
import { updatePersonCommand } from "../routes/people";

const id = z.string().trim().min(1).max(300);
const membership = z.object({ personId: id, householdId: id }).strict();

export const noteHouseholdSchemas = {
  create_note: z.object({ fields: CreateNoteBody.strict() }).strict(),
  update_note: z.object({ id, fields: UpdateNoteBody.strict() }).strict(),
  archive_note: z.object({ id }).strict(),
  create_household: z.object({ fields: CreateHouseholdBody.strict() }).strict(),
  update_household: z.object({ id, fields: UpdateHouseholdBody.strict() }).strict(),
  add_household_member: membership,
  remove_household_member: membership,
};

/** Household membership is the person's primary household, exactly as the
 * individual page's "Primary household" card saves it (PATCH person). */
const addHouseholdMember: ChiefCommand = async (req, res, origin) => {
  const { personId, householdId } = membership.parse(req.body);
  req.params = { id: personId };
  req.body = { primaryHouseholdId: householdId };
  return updatePersonCommand(req, res, origin);
};

const removeHouseholdMember: ChiefCommand = async (req, res, origin) => {
  const { personId, householdId } = membership.parse(req.body);
  const [person] = await db
    .select({ primaryHouseholdId: people.primaryHouseholdId })
    .from(people)
    .where(eq(people.id, personId));
  if (person && person.primaryHouseholdId !== householdId) {
    res.status(409).json({
      error: "not_a_member",
      message: "This person is not a member of that household. Nothing was changed.",
    });
    return;
  }
  req.params = { id: personId };
  req.body = { primaryHouseholdId: null };
  return updatePersonCommand(req, res, origin);
};

export const noteHouseholdCommands = {
  create_note: { command: createNoteCommand, entityType: "note", collection: "note", page: "feed" },
  update_note: { command: updateNoteCommand, entityType: "note", collection: "note", page: "feed" },
  archive_note: { command: archiveNoteCommand, entityType: "note", collection: "note", page: "feed" },
  create_household: { command: createHouseholdCommand, entityType: "household", collection: "household", page: "households" },
  update_household: { command: updateHouseholdCommand, entityType: "household", collection: "household", page: "households" },
  add_household_member: { command: addHouseholdMember, entityType: "person", collection: "people", page: "individuals" },
  remove_household_member: { command: removeHouseholdMember, entityType: "person", collection: "people", page: "individuals" },
};

export const NOTE_HOUSEHOLD_DESCRIPTIONS: Record<keyof typeof noteHouseholdCommands, string> = {
  create_note: "Add a note linked to people, organizations, households, opportunities or gifts. Shows on each linked record.",
  update_note: "Edit a note's text or links. Links can be removed; history keeps the old values.",
  archive_note: "Archive a note (reversible; nothing is deleted).",
  create_household: "Create a household (name, active). Add members with add_household_member.",
  update_household: "Rename a household or mark it no longer intact (active=false).",
  add_household_member: "Make a household the person's primary household (moves them out of any other).",
  remove_household_member: "Clear the person's primary household if it is this household.",
};
