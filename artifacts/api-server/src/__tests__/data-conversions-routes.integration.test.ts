import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const RAW_DB_URL = process.env.DATABASE_URL;
const HAS_DB = !!RAW_DB_URL && !/test:test@localhost:5432\/test/.test(RAW_DB_URL);

const { currentUser } = vi.hoisted(() => ({ currentUser: { id: "dc_member", role: "team_member" as string } }));

vi.mock("../middlewares/requireAuth", () => ({
  requireAuth: (req: { appUser?: { id: string; role: string } }, _res: unknown, next: () => void) => {
    req.appUser = { ...currentUser };
    next();
  },
}));
vi.mock("@clerk/express", () => ({
  clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

let server: Server;
let baseUrl = "";

async function call(path: string, method = "GET", body?: unknown) {
  const response = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, json: await response.json().catch(() => null) };
}

beforeAll(async () => {
  if (!HAS_DB) return;
  const { default: app } = await import("../app");
  server = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe.skipIf(!HAS_DB)("data conversions API", () => {
  it("refuses non-admins on every endpoint", async () => {
    currentUser.role = "team_member";
    const checks = await Promise.all([
      call("/admin/data-conversions"),
      call("/admin/data-conversions/runs/x"),
      call("/admin/data-conversions/apply-waiting-schema", "POST"),
      call("/admin/data-conversions/0303_backfill_open_task_owners.sql/dry-run", "POST"),
      call("/admin/data-conversions/0303_backfill_open_task_owners.sql/run", "POST"),
      call("/admin/data-conversions/0303_backfill_open_task_owners.sql/mark-applied", "POST", { note: "x" }),
    ]);
    expect(checks.map((c) => c.status)).toEqual([403, 403, 403, 403, 403, 403]);
  });

  it("lets an admin list conversions and reach mark-applied", async () => {
    currentUser.role = "admin";
    const list = await call("/admin/data-conversions");
    expect(list.status).toBe(200);
    expect(Array.isArray(list.json.conversions)).toBe(true);
    // A file that doesn't exist reaches the handler (not the dry-run/run route) and is refused by name.
    const mark = await call("/admin/data-conversions/9999_missing.sql/mark-applied", "POST", { note: "test" });
    expect(mark).toEqual({ status: 400, json: { error: "Data conversion was not found" } });
    expect((await call("/admin/data-conversions/runs/00000000-0000-0000-0000-000000000000")).status).toBe(404);
  });
});
