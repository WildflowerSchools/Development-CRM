import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { eq, inArray } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";
import { db } from "@workspace/db";
import { users, type User } from "@workspace/db/schema";
import { getAppUser } from "../lib/appRequest";
import { requireAuth } from "../middlewares/requireAuth";

const identities = vi.hoisted(() => new Map<string, string>());
vi.mock("@clerk/express", () => ({
  getAuth: (req: Request) => ({ userId: req.headers["x-test-user"] }),
  clerkClient: { users: { getUser: async (id: string) => ({
    primaryEmailAddressId: "primary",
    emailAddresses: [{ id: "primary", emailAddress: identities.get(id), verification: { status: "verified" } }],
  }) } },
}));

const ids: string[] = [];
async function invite(role: User["role"]) {
  if (!new URL(process.env.DATABASE_URL ?? "").pathname.endsWith("_test")) {
    throw new Error("Invitation fixtures require the isolated test database");
  }
  const id = randomUUID();
  const email = id + "@example.org";
  await db.insert(users).values({ id, email, clerkId: "pending_" + id, role });
  ids.push(id);
  return { id, email };
}

async function signIn(key: string, method = "GET") {
  const req = { headers: { "x-test-user": key }, path: "/contacts", method } as unknown as Request;
  let status = 0;
  const res = {
    status(code: number) { status = code; return this; },
    json() { return this; },
  } as unknown as Response;
  await requireAuth(req, res, (err?: unknown) => {
    if (err) throw err;
    status = 200;
  });
  return { status, user: getAppUser(req) };
}

afterAll(async () => {
  if (ids.length) await db.delete(users).where(inArray(users.id, ids));
});

describe("administrator-approved first sign-in", () => {
  it("allows concurrent requests from the same identity and preserves administrator access", async () => {
    const row = await invite("admin");
    const key = randomUUID();
    identities.set(key, row.email);
    const results = await Promise.all([signIn(key), signIn(key, "POST")]);
    for (const result of results) {
      expect(result).toMatchObject({ status: 200, user: { id: row.id, clerkId: key, role: "admin" } });
    }
  });

  it("binds one identity only and keeps a historical read-only account restricted", async () => {
    const row = await invite("read_only");
    const keys = [randomUUID(), randomUUID()];
    for (const key of keys) identities.set(key, row.email);
    const results = await Promise.all(keys.map(key => signIn(key)));
    expect(results.map(r => r.status).sort()).toEqual([200, 403]);
    const winner = results.findIndex(r => r.status === 200);
    const [saved] = await db.select().from(users).where(eq(users.id, row.id));
    expect(saved).toMatchObject({ clerkId: keys[winner], role: "read_only" });
    expect((await signIn(keys[winner]!, "PATCH")).status).toBe(403);
    expect((await signIn(keys[1 - winner]!)).status).toBe(403);
  });
});
