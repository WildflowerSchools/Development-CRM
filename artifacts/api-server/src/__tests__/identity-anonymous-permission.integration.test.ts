import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const RAW_DB_URL = process.env.DATABASE_URL;
const HAS_DB =
  !!RAW_DB_URL && !/test:test@localhost:5432\/test/.test(RAW_DB_URL);

const RUN = `anonymous_permission_${Date.now()}`;
const OWNER_ID = `${RUN}_owner`;
const OTHER_ID = `${RUN}_other`;
const ADMIN_ID = `${RUN}_admin`;
const PERSON_ID = `${RUN}_person`;
const PERSON_ANON_ID = `${RUN}_person_anon`;
const ORG_ID = `${RUN}_org`;
const ORG_ANON_ID = `${RUN}_org_anon`;

const auth = vi.hoisted(() => ({
  current: { id: "", role: "" } as { id: string; role: string },
}));

vi.mock("../middlewares/requireAuth", () => ({
  requireAuth: (
    req: { appUser?: { id: string; role: string } },
    _res: unknown,
    next: () => void,
  ) => {
    req.appUser = auth.current;
    next();
  },
}));

type Db = typeof import("@workspace/db");
let db: Db["db"];
let schema: {
  users: Db["users"];
  people: Db["people"];
  organizations: Db["organizations"];
  auditLog: Db["auditLog"];
};
let eqFn: (typeof import("drizzle-orm"))["eq"];
let andFn: (typeof import("drizzle-orm"))["and"];
let inArrayFn: (typeof import("drizzle-orm"))["inArray"];
let server: Server;
let baseUrl = "";

async function patch(
  kind: "people" | "organizations",
  id: string,
  data: Record<string, unknown>,
) {
  const response = await fetch(`${baseUrl}/api/${kind}/${id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(data),
  });
  return {
    status: response.status,
    json: (await response.json()) as { error?: string; message?: string },
  };
}

async function updateAuditCount(entityType: "person" | "organization", id: string) {
  return (
    await db
      .select()
      .from(schema.auditLog)
      .where(
        andFn(
          eqFn(schema.auditLog.entityType, entityType),
          eqFn(schema.auditLog.entityId, id),
          eqFn(schema.auditLog.action, "update"),
        ),
      )
  ).length;
}

beforeAll(async () => {
  if (!HAS_DB) return;
  const dbMod = await import("@workspace/db");
  const drizzle = await import("drizzle-orm");
  db = dbMod.db;
  schema = {
    users: dbMod.users,
    people: dbMod.people,
    organizations: dbMod.organizations,
    auditLog: dbMod.auditLog,
  };
  eqFn = drizzle.eq;
  andFn = drizzle.and;
  inArrayFn = drizzle.inArray;

  await db.insert(schema.users).values([
    { id: OWNER_ID, clerkId: `clerk_${OWNER_ID}`, email: `${OWNER_ID}@wildflowerschools.org`, role: "team_member" },
    { id: OTHER_ID, clerkId: `clerk_${OTHER_ID}`, email: `${OTHER_ID}@wildflowerschools.org`, role: "team_member" },
    { id: ADMIN_ID, clerkId: `clerk_${ADMIN_ID}`, email: `${ADMIN_ID}@wildflowerschools.org`, role: "admin" },
  ]);
  await db.insert(schema.people).values([
    { id: PERSON_ID, fullName: `Visible person ${RUN}`, ownerUserId: OWNER_ID, anonymous: false },
    { id: PERSON_ANON_ID, fullName: `Anonymous person ${RUN}`, ownerUserId: OWNER_ID, anonymous: true },
  ]);
  await db.insert(schema.organizations).values([
    { id: ORG_ID, name: `Visible organization ${RUN}`, ownerUserId: OWNER_ID, anonymous: false },
    { id: ORG_ANON_ID, name: `Anonymous organization ${RUN}`, ownerUserId: OWNER_ID, anonymous: true },
  ]);

  const { default: app } = await import("../app");
  server = await new Promise<Server>((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  if (!HAS_DB) return;
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await db
    .delete(schema.auditLog)
    .where(inArrayFn(schema.auditLog.entityId, [PERSON_ID, PERSON_ANON_ID, ORG_ID, ORG_ANON_ID]));
  await db.delete(schema.people).where(inArrayFn(schema.people.id, [PERSON_ID, PERSON_ANON_ID]));
  await db.delete(schema.organizations).where(inArrayFn(schema.organizations.id, [ORG_ID, ORG_ANON_ID]));
  await db.delete(schema.users).where(inArrayFn(schema.users.id, [OWNER_ID, OTHER_ID, ADMIN_ID]));
}, 60_000);

describe.skipIf(!HAS_DB)("anonymous identity change permission", () => {
  it("refuses non-owner attempts to set anonymous without changing rows or writing audit history", async () => {
    auth.current = { id: OTHER_ID, role: "team_member" };
    const personAudits = await updateAuditCount("person", PERSON_ID);
    const orgAudits = await updateAuditCount("organization", ORG_ID);

    for (const [kind, id] of [["people", PERSON_ID], ["organizations", ORG_ID]] as const) {
      const result = await patch(kind, id, { anonymous: true });
      expect(result.status).toBe(403);
      expect(result.json).toEqual({
        error: "anonymous_change_not_allowed",
        message: "Only an admin or this record's owner can change whether it is anonymous.",
      });
    }

    expect((await db.select().from(schema.people).where(eqFn(schema.people.id, PERSON_ID)))[0]?.anonymous).toBe(false);
    expect((await db.select().from(schema.organizations).where(eqFn(schema.organizations.id, ORG_ID)))[0]?.anonymous).toBe(false);
    expect(await updateAuditCount("person", PERSON_ID)).toBe(personAudits);
    expect(await updateAuditCount("organization", ORG_ID)).toBe(orgAudits);
  });

  it("refuses non-owner attempts to clear anonymous without changing rows or writing audit history", async () => {
    auth.current = { id: OTHER_ID, role: "team_member" };
    const personAudits = await updateAuditCount("person", PERSON_ANON_ID);
    const orgAudits = await updateAuditCount("organization", ORG_ANON_ID);

    for (const [kind, id] of [["people", PERSON_ANON_ID], ["organizations", ORG_ANON_ID]] as const) {
      const result = await patch(kind, id, { anonymous: false });
      expect(result.status).toBe(403);
      expect(result.json.error).toBe("anonymous_change_not_allowed");
    }

    expect((await db.select().from(schema.people).where(eqFn(schema.people.id, PERSON_ANON_ID)))[0]?.anonymous).toBe(true);
    expect((await db.select().from(schema.organizations).where(eqFn(schema.organizations.id, ORG_ANON_ID)))[0]?.anonymous).toBe(true);
    expect(await updateAuditCount("person", PERSON_ANON_ID)).toBe(personAudits);
    expect(await updateAuditCount("organization", ORG_ANON_ID)).toBe(orgAudits);
  });

  it("allows the owner and an admin to change anonymous", async () => {
    auth.current = { id: OWNER_ID, role: "team_member" };
    expect((await patch("people", PERSON_ID, { anonymous: true })).status).toBe(200);
    expect((await patch("organizations", ORG_ID, { anonymous: true })).status).toBe(200);

    auth.current = { id: ADMIN_ID, role: "admin" };
    expect((await patch("people", PERSON_ID, { anonymous: false })).status).toBe(200);
    expect((await patch("organizations", ORG_ID, { anonymous: false })).status).toBe(200);
  });

  it("still lets a non-owner change ownerUserId on anonymous records", async () => {
    auth.current = { id: OTHER_ID, role: "team_member" };
    expect((await patch("people", PERSON_ANON_ID, { ownerUserId: OTHER_ID })).status).toBe(200);
    expect((await patch("organizations", ORG_ANON_ID, { ownerUserId: OTHER_ID })).status).toBe(200);

    expect((await db.select().from(schema.people).where(eqFn(schema.people.id, PERSON_ANON_ID)))[0]?.ownerUserId).toBe(OTHER_ID);
    expect((await db.select().from(schema.organizations).where(eqFn(schema.organizations.id, ORG_ANON_ID)))[0]?.ownerUserId).toBe(OTHER_ID);
  });
});
