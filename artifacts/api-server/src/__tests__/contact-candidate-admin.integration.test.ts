import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const RAW_DB_URL = process.env.DATABASE_URL;
const HAS_DB = !!RAW_DB_URL && !/test:test@localhost:5432\/test/.test(RAW_DB_URL);
const RUN = `candidate_admin_${Date.now()}`;
const ADMIN_ID = `${RUN}_admin`;
const MEMBER_ID = `${RUN}_member`;
const PERSON_ID = `${RUN}_person`;
const CANDIDATE_EMAIL = `${RUN}@example.org`.toLowerCase();
const OTHER_EMAIL = `${RUN}.other@example.org`.toLowerCase();
const BAD_ACCEPT_EMAIL = `${RUN}.bad@example.org`.toLowerCase();
const ACCEPT_PROP = `${RUN}_accept`;
const REJECT_PROP = `${RUN}_reject`;
const BAD_ACCEPT_PROP = `${RUN}_bad_accept`;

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
let eqFn: (typeof import("drizzle-orm"))["eq"];
let inArrayFn: (typeof import("drizzle-orm"))["inArray"];
let server: Server;
let baseUrl = "";

function proposal(id: string, subjectEmail: string) {
  return {
    id,
    mailboxUserId: MEMBER_ID,
    kind: "contact_candidate" as const,
    status: "pending" as const,
    dedupeKey: `contact_candidate:${subjectEmail}`,
    subjectEmail,
    payload: {
      likelihood: 70,
      category: "program_officer_or_foundation_staff",
      rationale: "Relevant sender.",
      model: "claude-haiku-5-5",
      scoredAt: new Date().toISOString(),
      sourceMessages: [],
    },
  };
}

beforeAll(async () => {
  if (!HAS_DB) return;
  dbMod = await import("@workspace/db");
  const drizzle = await import("drizzle-orm");
  db = dbMod.db;
  eqFn = drizzle.eq;
  inArrayFn = drizzle.inArray;
  await db.insert(dbMod.users).values([
    { id: ADMIN_ID, clerkId: `clerk_${ADMIN_ID}`, email: `${ADMIN_ID}@wildflowerschools.org`, role: "admin" },
    { id: MEMBER_ID, clerkId: `clerk_${MEMBER_ID}`, email: `${MEMBER_ID}@wildflowerschools.org`, role: "team_member" },
  ]);
  await db.insert(dbMod.people).values({ id: PERSON_ID, firstName: "Candidate", lastName: "Person" });
  await db.insert(dbMod.emails).values({ id: `${RUN}_email`, email: CANDIDATE_EMAIL, personId: PERSON_ID });
  await db.insert(dbMod.emailProposals).values([
    proposal(ACCEPT_PROP, CANDIDATE_EMAIL),
    proposal(REJECT_PROP, OTHER_EMAIL),
    proposal(BAD_ACCEPT_PROP, BAD_ACCEPT_EMAIL),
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
  await db.delete(dbMod.emailContactCandidateSuppressions)
    .where(inArrayFn(dbMod.emailContactCandidateSuppressions.senderEmail, [CANDIDATE_EMAIL, OTHER_EMAIL]));
  await db.delete(dbMod.emailProposals)
    .where(inArrayFn(dbMod.emailProposals.id, [ACCEPT_PROP, REJECT_PROP, BAD_ACCEPT_PROP]));
  await db.delete(dbMod.emails).where(eqFn(dbMod.emails.id, `${RUN}_email`));
  await db.delete(dbMod.people).where(eqFn(dbMod.people.id, PERSON_ID));
  await db.delete(dbMod.users).where(inArrayFn(dbMod.users.id, [ADMIN_ID, MEMBER_ID]));
}, 60_000);

describe.skipIf(!HAS_DB)("contact candidate review administration", () => {
  it("accepts only after the selected person has the candidate email", async () => {
    auth.current = { id: MEMBER_ID, role: "team_member" };
    const accepted = await fetch(`${baseUrl}/api/email-proposals/${ACCEPT_PROP}/accept`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ createdPersonId: PERSON_ID }),
    });
    expect(accepted.status).toBe(200);
    const [row] = await db.select().from(dbMod.emailProposals)
      .where(eqFn(dbMod.emailProposals.id, ACCEPT_PROP));
    expect(row.status).toBe("applied");

    const rejected = await fetch(`${baseUrl}/api/email-proposals/${BAD_ACCEPT_PROP}/accept`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ createdPersonId: PERSON_ID }),
    });
    expect(rejected.status).toBe(400);
    const [stillPending] = await db.select().from(dbMod.emailProposals)
      .where(eqFn(dbMod.emailProposals.id, BAD_ACCEPT_PROP));
    expect(stillPending.status).toBe("pending");
  }, 30_000);

  it("dismisses a candidate into a sender suppression that an admin can remove", async () => {
    auth.current = { id: MEMBER_ID, role: "team_member" };
    const dismissed = await fetch(`${baseUrl}/api/email-proposals/${REJECT_PROP}/reject`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reviewerNote: "Not relevant" }),
    });
    expect(dismissed.status).toBe(200);
    const [suppression] = await db.select().from(dbMod.emailContactCandidateSuppressions)
      .where(eqFn(dbMod.emailContactCandidateSuppressions.senderEmail, OTHER_EMAIL));
    expect(suppression.createdByUserId).toBe(MEMBER_ID);
    expect(suppression.reason).toBe("Not relevant");

    auth.current = { id: ADMIN_ID, role: "admin" };
    const listed = await fetch(`${baseUrl}/api/admin/contact-candidate-suppressions`);
    expect(listed.status).toBe(200);
    expect(JSON.stringify(await listed.json())).toContain(OTHER_EMAIL);
    const removed = await fetch(
      `${baseUrl}/api/admin/contact-candidate-suppressions/${encodeURIComponent(OTHER_EMAIL)}`,
      { method: "DELETE" },
    );
    expect(removed.status).toBe(204);
    const rows = await db.select().from(dbMod.emailContactCandidateSuppressions)
      .where(eqFn(dbMod.emailContactCandidateSuppressions.senderEmail, OTHER_EMAIL));
    expect(rows).toHaveLength(0);
  }, 30_000);

  it("keeps suppression administration and the scan admin-only", async () => {
    auth.current = { id: MEMBER_ID, role: "team_member" };
    expect((await fetch(`${baseUrl}/api/admin/contact-candidate-suppressions`)).status).toBe(403);
    expect((await fetch(`${baseUrl}/api/admin/contact-candidates/scan-recent`, { method: "POST" })).status).toBe(403);
  }, 30_000);
});
