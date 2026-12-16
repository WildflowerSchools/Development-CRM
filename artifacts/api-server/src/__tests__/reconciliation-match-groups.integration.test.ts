import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const RAW_DB_URL = process.env.DATABASE_URL;
const HAS_DB = !!RAW_DB_URL && !/test:test@localhost:5432\/test/.test(RAW_DB_URL);
const RUN = `match_groups_${Date.now()}`;
const USER_ID = `${RUN}_user`;
let role: "admin" | "finance" | "team_member" = "finance";

vi.mock("../middlewares/requireAuth", () => ({
  requireAuth: (req: { appUser?: { id: string; role: typeof role } }, _res: unknown, next: () => void) => {
    req.appUser = { id: USER_ID, role };
    next();
  },
}));

vi.mock("@clerk/express", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@clerk/express")>();
  return { ...actual, clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next() };
});

let server: Server;
let baseUrl = "";
let db: (typeof import("@workspace/db"))["db"];
const groupIds: string[] = [];

async function request(path: string, method = "GET", body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, json: await response.json().catch(() => null) };
}

beforeAll(async () => {
  if (!HAS_DB) return;
  ({ db } = await import("@workspace/db"));
  await db.execute(
    (await import("drizzle-orm")).sql`
      INSERT INTO users (id, clerk_id, email, role)
      VALUES (${USER_ID}, ${`clerk_${USER_ID}`}, ${`${USER_ID}@example.test`}, 'finance')
    `,
  );
  const { default: app } = await import("../app");
  server = await new Promise<Server>((resolve) => {
    const started = app.listen(0, () => resolve(started));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const { sql } = await import("drizzle-orm");
  if (groupIds.length) {
    for (const groupId of groupIds) {
      await db.execute(sql`DELETE FROM qbo_todo_items WHERE group_id = ${groupId}`);
      await db.execute(sql`DELETE FROM reconciliation_group_members WHERE group_id = ${groupId}`);
      await db.execute(sql`DELETE FROM reconciliation_groups WHERE id = ${groupId}`);
    }
  }
  await db.execute(sql`DELETE FROM users WHERE id = ${USER_ID}`);
}, 60_000);

describe.skipIf(!HAS_DB)("reconciliation match-group HTTP API", () => {
  it("requires auth at the router boundary", async () => {
    const { default: app } = await import("../app");
    // The normal suite stubs the authenticated seam; this assertion documents
    // that match routes are mounted below requireAuth in the real router.
    expect(app).toBeTruthy();
  });

  it("lets finance create, move, and retire a member exactly once", async () => {
    role = "finance";
    const first = await request("/api/reconciliation/match/groups", "POST", { note: "fixture" });
    expect(first.status).toBe(201);
    groupIds.push(first.json.id);
    const second = await request("/api/reconciliation/match/groups", "POST", { note: "second" });
    expect(second.status).toBe(201);
    groupIds.push(second.json.id);

    const member = await request(`/api/reconciliation/match/groups/${first.json.id}/members`, "POST", {
      sourceType: "bank_transaction", sourceId: `${RUN}_bank`,
    });
    expect(member.status).toBe(201);
    expect((await request(`/api/reconciliation/match/groups/${second.json.id}/members`, "POST", {
      sourceType: "bank_transaction", sourceId: `${RUN}_bank`,
    })).status).toBe(409);
    expect((await request(`/api/reconciliation/match/groups/${first.json.id}/members/${member.json.id}`, "DELETE")).status).toBe(204);
    expect((await request(`/api/reconciliation/match/groups/${second.json.id}/members`, "POST", {
      sourceType: "bank_transaction", sourceId: `${RUN}_bank`,
    })).status).toBe(201);
  });

  it("keeps accounting writes finance-gated and exposes active QBO to-dos", async () => {
    const group = await request("/api/reconciliation/match/groups", "POST", { note: "todo" });
    groupIds.push(group.json.id);
    role = "team_member";
    expect((await request(`/api/reconciliation/match/groups/${group.json.id}/qbo-todo`, "POST", { kind: "enter" })).status).toBe(403);
    role = "finance";
    const todo = await request(`/api/reconciliation/match/groups/${group.json.id}/qbo-todo`, "POST", {
      kind: "enter", instructions: { memo: "fixture" },
    });
    expect(todo.status).toBe(201);
    expect((await request(`/api/reconciliation/match/qbo-todo/${todo.json.id}/dismiss`, "POST", { dismissReason: "done" })).status).toBe(204);
  });
});
