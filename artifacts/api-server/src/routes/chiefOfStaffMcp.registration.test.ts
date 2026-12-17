import express from "express";
import type { Server } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const reads = vi.hoisted(() => ({ tool: vi.fn() }));
vi.mock("../lib/chiefOfStaffRead", () => ({ readChiefOfStaffTool: reads.tool }));

// Deliberately import the production router, not just chiefOfStaffMcp.
// Removing its registration, or mounting it after an auth-gated subrouter,
// must fail these HTTP checks even if the standalone MCP tests still pass.
import apiRouter from "./index";
import { PERSONAL_SIGN_IN_REQUIRED } from "./chiefOfStaffMcp";

let server: Server;
let url: string;
let crmUrl: string;
const token = "synthetic-registration-test-only";
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api", apiRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing test listener");
  url = `http://127.0.0.1:${address.port}/api/integrations/chief-of-staff/mcp`;
  crmUrl = `http://127.0.0.1:${address.port}/api/integrations/crm/mcp`;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});
afterAll(() => new Promise<void>((resolve, reject) => {
  server.close((error) => error ? reject(error) : resolve());
}));

describe("connector registration before session guards", () => {
  it("answers the retired shared-token address with the sign-in message, even with the old token", async () => {
    vi.stubEnv("CHIEF_OF_STAFF_MCP_AUTH_TOKEN", token);
    for (const [method, params] of [
      ["initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "registration-proof", version: "1" } }],
      ["tools/list", {}],
      ["tools/call", { name: "list_my_action_items", arguments: {} }],
    ] as const) {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: method, method, params }),
      });
      expect(response.status, `${method} must be reached before session auth`).toBe(200);
      const body = await response.json();
      if (method === "initialize") expect(body.result.instructions).toBe(PERSONAL_SIGN_IN_REQUIRED);
      if (method === "tools/list") expect(body.result.tools).toEqual([]);
      if (method === "tools/call") expect(body.result.content[0].text).toBe(PERSONAL_SIGN_IN_REQUIRED);
    }
    expect(reads.tool).not.toHaveBeenCalled();
  });

  it("serves the per-person address at its own OAuth guard, not the normal login guard", async () => {
    vi.stubEnv("MCP_RESOURCE_URL", "");
    const response = await fetch(crmUrl, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "crm_mcp_oauth_not_configured" });
    expect(reads.tool).not.toHaveBeenCalled();
  });
});
