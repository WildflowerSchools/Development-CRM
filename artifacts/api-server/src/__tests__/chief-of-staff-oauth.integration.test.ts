import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { db } from "@workspace/db";
import * as s from "@workspace/db/schema";
import { eq, inArray } from "drizzle-orm";

const resourceUrl = "https://wfcrm.example/api/integrations/crm/mcp";
vi.mock("@clerk/mcp-tools/express", () => ({
  isClerkAuthInfo: (auth: unknown) => !!(auth && typeof auth === "object" && "extra" in auth),
  mcpAuth: () => (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const token = /^Bearer\s+(\S+)$/i.exec(req.get("authorization") ?? "")?.[1];
    const userId = token ? ({
      "valid-admin": "oauth_admin",
      "valid-member": "oauth_member",
      "valid-read-only": "oauth_read_only",
      "valid-archived": "oauth_archived",
    } as Record<string, string>)[token] : undefined;
    if (!userId) {
      res.setHeader("WWW-Authenticate", 'Bearer resource_metadata="https://wfcrm.example/.well-known/oauth-protected-resource/api/integrations/crm/mcp"');
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    (req as express.Request & { auth?: unknown }).auth = {
      extra: { userId, verifiedBy: "clerk" },
    };
    next();
  },
  protectedResourceMetadataHandler: () => (_req: express.Request, res: express.Response) => res.json({}),
  authorizationServerMetadataHandler: () => (_req: express.Request, res: express.Response) => res.json({}),
}));

import chiefRouter, { CRM_MCP_PATH } from "../routes/chiefOfStaffMcp";

const run = `chief_oauth_${Date.now()}`;
const ids = {
  admin: "oauth_admin",
  member: "oauth_member",
  readOnly: "oauth_read_only",
  archived: "oauth_archived",
  other: "oauth_other",
  hidden: `${run}_hidden`,
  task: `${run}_task`,
};
let server: Server;
let base: string;

const rpc = (method: string, params?: unknown) => ({
  jsonrpc: "2.0", id: 1, method, params,
});
async function call(token: string | undefined, body: unknown) {
  const response = await fetch(`${base}${CRM_MCP_PATH}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { response, body: await response.json() };
}

beforeAll(async () => {
  vi.stubEnv("MCP_RESOURCE_URL", resourceUrl);
  vi.stubEnv("CLERK_PUBLISHABLE_KEY", "pk_test_oauth");
  vi.stubEnv("CLERK_SECRET_KEY", "sk_test_oauth");
  await db.insert(s.users).values([
    { id: ids.admin, clerkId: ids.admin, email: `${run}-admin@example.test`, role: "admin", displayName: "OAuth Admin" },
    { id: ids.member, clerkId: ids.member, email: `${run}-member@example.test`, role: "team_member", displayName: "OAuth Member" },
    { id: ids.readOnly, clerkId: ids.readOnly, email: `${run}-readonly@example.test`, role: "read_only" },
    { id: ids.archived, clerkId: ids.archived, email: `${run}-archived@example.test`, role: "team_member", archivedAt: new Date() },
    { id: ids.other, clerkId: ids.other, email: `${run}-other@example.test`, role: "team_member" },
  ]);
  await db.insert(s.people).values({
    id: ids.hidden, fullName: "Hidden OAuth Identity", priority: "high", anonymous: true, ownerUserId: ids.other,
  });
  await db.insert(s.tasks).values({
    id: ids.task, title: "OAuth member task", assigneeUserId: ids.member, createdByUserId: ids.member,
  });
  const app = express();
  app.use(express.json());
  app.use("/api", chiefRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No listener");
  base = `http://127.0.0.1:${address.port}/api`;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await db.delete(s.auditLog).where(inArray(s.auditLog.actorUserId, [ids.admin, ids.member]));
  await db.delete(s.tasks).where(eq(s.tasks.id, ids.task));
  await db.delete(s.people).where(eq(s.people.id, ids.hidden));
  await db.delete(s.users).where(inArray(s.users.id, [ids.admin, ids.member, ids.readOnly, ids.archived, ids.other]));
});

describe("OAuth-protected CRM MCP", () => {
  it("challenges missing and wrong-audience tokens with the protected-resource metadata URL", async () => {
    for (const token of [undefined, "wrong-audience"]) {
      const result = await call(token, rpc("tools/list"));
      expect(result.response.status).toBe(401);
      expect(result.response.headers.get("www-authenticate")).toBe(
        'Bearer resource_metadata="https://wfcrm.example/.well-known/oauth-protected-resource/api/integrations/crm/mcp"',
      );
    }
  });

  it("refuses read-only and archived CRM accounts", async () => {
    for (const token of ["valid-read-only", "valid-archived"]) {
      const result = await call(token, rpc("tools/list"));
      expect(result.response.status).toBe(403);
    }
  });

  it("hides feedback tools from team members and treats calls to them as unknown", async () => {
    const listed = await call("valid-member", rpc("tools/list"));
    expect(listed.body.result.tools.map((tool: { name: string }) => tool.name)).not.toContain("list_feedback");
    const called = await call("valid-member", rpc("tools/call", { name: "list_feedback", arguments: {} }));
    expect(called.body.error).toMatchObject({ code: -32602, message: "Unknown tool or invalid parameters" });
  });

  it("shows feedback tools to an administrator", async () => {
    const listed = await call("valid-admin", rpc("tools/list"));
    expect(listed.body.result.tools.map((tool: { name: string }) => tool.name)).toEqual(expect.arrayContaining([
      "list_feedback", "get_feedback", "update_feedback",
    ]));
  });

  it("runs writes and audit history as the signed-in CRM user", async () => {
    const created = await call("valid-member", rpc("tools/call", {
      name: "create_action_item", arguments: { fields: { title: "OAuth audit task" } },
    }));
    expect(created.body.result.isError).not.toBe(true);
    const taskId = created.body.result.structuredContent.id as string;
    const history = await db.select().from(s.auditLog).where(eq(s.auditLog.entityId, taskId));
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ actorUserId: ids.member, metadata: { source: "chief-of-staff", tool: "create_action_item" } });
    await db.delete(s.tasks).where(eq(s.tasks.id, taskId));
  });

  it("uses the signed-in user's tasks and visibility rules for reads", async () => {
    const actions = await call("valid-member", rpc("tools/call", {
      name: "list_my_action_items", arguments: {},
    }));
    expect(actions.body.result.structuredContent.rows.map((row: { id: string }) => row.id)).toContain(ids.task);
    const vips = await call("valid-member", rpc("tools/call", { name: "list_vips", arguments: { limit: 100 } }));
    expect(vips.body.result.structuredContent.rows.map((row: { id: string }) => row.id)).not.toContain(ids.hidden);
  });
});

