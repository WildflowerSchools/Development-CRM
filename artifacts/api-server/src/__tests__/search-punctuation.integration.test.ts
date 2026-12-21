import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

/**
 * Punctuation- and spacing-tolerant name search (lib/searchKeySql.ts) through
 * the real HTTP routes: the unified GET /search box (also behind the Claude
 * connector's search_records) and the list-page / picker searches on
 * organizations, people and households.
 *
 * A made-up organization "Q&R <run> Bank" must be found by "Q+R <run>",
 * "Q & R <run>", "q.r. <run>" and "Q and R <run>", and the reverse holds for a
 * household named with "and". Only the Clerk auth gate is mocked. Skips when
 * no real DATABASE_URL is configured.
 */

const RAW_DB_URL = process.env.DATABASE_URL;
const HAS_DB =
  !!RAW_DB_URL && !/test:test@localhost:5432\/test/.test(RAW_DB_URL);

const RUN = `punctspec${Date.now()}`;
const USER_ID = `${RUN}_user`;
const ORG_ID = `${RUN}_org`;
const PERSON_ID = `${RUN}_person`;
const HH_ID = `${RUN}_hh`;

const ORG_NAME = `Q&R ${RUN} Bank`;
const PERSON_NAME = `Jo-Ann O'Reilly${RUN}`;
const HH_NAME = `Lee and Kim ${RUN}`;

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
  organizations: Db["organizations"];
  people: Db["people"];
  households: Db["households"];
};
let eqFn: (typeof import("drizzle-orm"))["eq"];
let server: Server;
let baseUrl = "";

type Hit = { id: string; label: string; score: number };

async function getJson(path: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${baseUrl}/api${path}`);
  expect(res.status, path).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

async function searchBox(q: string, group: string): Promise<Hit[]> {
  const json = await getJson(`/search?q=${encodeURIComponent(q)}&limitPerType=20`);
  return json[group] as Hit[];
}

async function listIds(entity: string, q: string): Promise<string[]> {
  const json = await getJson(`/${entity}?search=${encodeURIComponent(q)}&limit=50`);
  return (json["data"] as { id: string }[]).map((r) => r.id);
}

beforeAll(async () => {
  if (!HAS_DB) return;
  const dbMod = await import("@workspace/db");
  const drizzle = await import("drizzle-orm");
  db = dbMod.db;
  schema = {
    users: dbMod.users,
    organizations: dbMod.organizations,
    people: dbMod.people,
    households: dbMod.households,
  };
  eqFn = drizzle.eq;

  await db.insert(schema.users).values({
    id: USER_ID,
    clerkId: `clerk_${USER_ID}`,
    email: `${USER_ID}@wildflowerschools.org`,
    role: "team_member",
  });
  await db.insert(schema.organizations).values({ id: ORG_ID, name: ORG_NAME });
  await db.insert(schema.people).values({ id: PERSON_ID, fullName: PERSON_NAME });
  await db.insert(schema.households).values({ id: HH_ID, name: HH_NAME });

  auth.current = { id: USER_ID, role: "team_member" };
  const { default: app } = await import("../app");
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  if (!HAS_DB) return;
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.delete(schema.households).where(eqFn(schema.households.id, HH_ID));
  await db.delete(schema.people).where(eqFn(schema.people.id, PERSON_ID));
  await db.delete(schema.organizations).where(eqFn(schema.organizations.id, ORG_ID));
  await db.delete(schema.users).where(eqFn(schema.users.id, USER_ID));
}, 60_000);

describe.skipIf(!HAS_DB)("punctuation-tolerant search", () => {
  const orgQueries = [
    `Q&R ${RUN}`,
    `Q+R ${RUN}`,
    `Q & R ${RUN}`,
    `q.r. ${RUN}`,
    `Q and R ${RUN}`,
    `QR${RUN}bank`,
  ];

  it.each(orgQueries)("search box finds the organization for %s", async (q) => {
    const hits = await searchBox(q, "organizations");
    expect(hits.map((h) => h.id)).toContain(ORG_ID);
  }, 30_000);

  it.each(orgQueries)("organization list and picker find it for %s", async (q) => {
    expect(await listIds("organizations", q)).toContain(ORG_ID);
  }, 30_000);

  it("ranks a punctuation-only difference in the same tier as a plain prefix match", async () => {
    const plain = (await searchBox(`Q&R ${RUN}`, "organizations")).find((h) => h.id === ORG_ID)!;
    const plus = (await searchBox(`Q+R ${RUN}`, "organizations")).find((h) => h.id === ORG_ID)!;
    expect(Math.floor(plain.score)).toBe(2);
    expect(Math.floor(plus.score)).toBe(2);
  }, 30_000);

  it("treats an exact match apart from punctuation as exact", async () => {
    const hit = (await searchBox(`Q + R ${RUN} bank`, "organizations")).find((h) => h.id === ORG_ID)!;
    // Exact tier (3) plus the trigram tiebreak, which already ignores punctuation.
    expect(hit.score).toBeGreaterThanOrEqual(3);
  }, 30_000);

  it("finds a household named with 'and' when typed with '&'", async () => {
    const q = `Lee & Kim ${RUN}`;
    expect((await searchBox(q, "households")).map((h) => h.id)).toContain(HH_ID);
    expect(await listIds("households", q)).toContain(HH_ID);
  }, 30_000);

  it("finds a person whatever hyphens and apostrophes are typed", async () => {
    const q = `joann oreilly${RUN}`;
    expect((await searchBox(q, "people")).map((h) => h.id)).toContain(PERSON_ID);
    expect(await listIds("people", q)).toContain(PERSON_ID);
  }, 30_000);

  it("does not match on a different name that shares the run token", async () => {
    expect(await listIds("organizations", `Q+S ${RUN}`)).not.toContain(ORG_ID);
  }, 30_000);
});
