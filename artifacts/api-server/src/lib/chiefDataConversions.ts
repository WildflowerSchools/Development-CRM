import type { Request } from "express";
import { z } from "zod";
import { listMigrationState, pool } from "@workspace/db";
import { ActivityMutationError, requireMutationActor } from "./activityMutations";
import { setAppUser } from "./appRequest";
import { resolveViewer, type ChiefViewer } from "./chiefOfStaffRead";
import { inputSchema } from "./chiefOfStaffSchemas";

export const chiefDataConversionSchemas = {
  list_data_conversions: z.object({}).strict(),
  get_data_conversion_run: z.object({ id: z.string().uuid() }).strict(),
};
export type ChiefDataConversionName = keyof typeof chiefDataConversionSchemas;
export const CHIEF_DATA_CONVERSION_TOOLS = Object.entries(chiefDataConversionSchemas).map(([name, schema]) => ({
  name,
  description: name === "list_data_conversions"
    ? "Admin-only read-only list of pending data conversions and recent conversion runs."
    : "Admin-only read-only detail for one data conversion run, including captured result sets.",
  inputSchema: inputSchema(schema),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}));

async function request(principal?: ChiefViewer) {
  const req = {} as Request;
  setAppUser(req, (principal ?? await resolveViewer()) as Parameters<typeof setAppUser>[1]);
  return req;
}
async function authorize(req: Request) {
  await pool.query("SELECT 1");
  const user = (req as Request & { appUser?: ChiefViewer }).appUser;
  if (!user || user.role !== "admin") throw new ActivityMutationError(403, "Your CRM account needs active administrator access.");
}
export async function callChiefDataConversion(
  name: ChiefDataConversionName,
  raw: unknown,
  principal?: ChiefViewer,
) {
  const req = await request(principal);
  await authorize(req);
  if (name === "list_data_conversions") {
    chiefDataConversionSchemas.list_data_conversions.parse(raw);
    return listMigrationState(pool);
  }
  const { id } = chiefDataConversionSchemas.get_data_conversion_run.parse(raw);
  const [row] = (await pool.query("SELECT * FROM crm_data_conversion_runs WHERE id=$1", [id])).rows;
  if (!row) throw new ActivityMutationError(404, "Data conversion run not found.");
  return row;
}
