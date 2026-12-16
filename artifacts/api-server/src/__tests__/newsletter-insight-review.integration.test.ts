import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const RAW_DB_URL = process.env.DATABASE_URL;
const HAS_DB = !!RAW_DB_URL && !/test:test@localhost:5432\/test/.test(RAW_DB_URL);
const RUN = `newsletter_review_${Date.now()}`;
const USER_ID = `${RUN}_user`;
const ACCEPT_ID = `${RUN}_accept`;
const REJECT_ID = `${RUN}_reject`;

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
let dbMod: Db;
let inArrayFn: (typeof import("drizzle-orm"))["inArray"];
let eqFn: (typeof import("drizzle-orm"))["eq"];
let server: Server;
let baseUrl = "";

beforeAll(async () => {
  if (!HAS_DB) return;
  dbMod = await import("@workspace/db");
  const drizzle = await import("drizzle-orm");
  db = dbMod.db;
  inArrayFn = drizzle.inArray;
  eqFn = drizzle.eq;
  await db.insert(dbMod.users).values({
    id: USER_ID,
    clerkId: `clerk_${USER_ID}`,
    email: `${USER_ID}@wildflowerschools.org`,
    role: "team_member",
  });
  await db.insert(dbMod.emailProposals).values([
    {
      id: ACCEPT_ID,
      mailboxUserId: USER_ID,
      kind: "newsletter_insight",
      status: "pending",
      dedupeKey: `${RUN}:accept`,
      proposedActions: [],
      payload: { headline: "Useful update" },
    },
    {
      id: REJECT_ID,
      mailboxUserId: USER_ID,
      kind: "newsletter_insight",
      status: "pending",
      dedupeKey: `${RUN}:reject`,
      proposedActions: [],
      payload: { headline: "Not useful" },
    },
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
  await db.delete(dbMod.emailProposals)
    .where(inArrayFn(dbMod.emailProposals.id, [ACCEPT_ID, REJECT_ID]));
  await db.delete(dbMod.users).where(eqFn(dbMod.users.id, USER_ID));
}, 60_000);

describe.skipIf(!HAS_DB)("newsletter insight review", () => {
  it("accepts as a no-side-effect acknowledgement and dismisses normally", async () => {
    auth.current = { id: USER_ID, role: "team_member" };
    const accepted = await fetch(`${baseUrl}/api/email-proposals/${ACCEPT_ID}/accept`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(accepted.status).toBe(200);
    expect((await accepted.json()).appliedActions).toEqual([]);

    const dismissed = await fetch(`${baseUrl}/api/email-proposals/${REJECT_ID}/reject`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(dismissed.status).toBe(200);

    const rows = await db.select().from(dbMod.emailProposals)
      .where(inArrayFn(dbMod.emailProposals.id, [ACCEPT_ID, REJECT_ID]));
    expect(rows.find((row) => row.id === ACCEPT_ID)?.status).toBe("applied");
    expect(rows.find((row) => row.id === REJECT_ID)?.status).toBe("rejected");
  }, 30_000);
});
