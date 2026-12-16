import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { db } from "@workspace/db";
import * as s from "@workspace/db/schema";
import { and, eq, inArray, sql } from "drizzle-orm";

// Real requireAuth (for the read-only guard); Clerk resolves the caller from a test header.
vi.mock("@clerk/express", async (importOriginal) => ({
  ...await importOriginal<typeof import("@clerk/express")>(),
  clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  getAuth: (req: { headers: Record<string, string | undefined> }) => ({
    userId: req.headers["x-test-clerk-id"] ?? null,
    sessionClaims: {},
  }),
}));

import { handleChiefOfStaffRequest } from "../routes/chiefOfStaffMcp";
import { chiefToolsForRole } from "../lib/chiefOfStaffToolAccess";
import { findAppGet } from "../lib/chiefAppReads";
import type { ChiefViewer } from "../lib/chiefOfStaffRead";
import searchRouter from "../routes/search";
import opportunitiesRouter from "../routes/opportunitiesAndPledges";
import tasksRouter from "../routes/tasks";
import usersRouter from "../routes/users";
import notesRouter from "../routes/notes";
import allocationsRouter from "../routes/pledgeAllocations";
import expectedPaymentsRouter from "../routes/pledgeExpectedPayments";
import lookupsRouter from "../routes/lookups";

const run = `chief_tools_${Date.now()}`;
const ids = {
  member: `${run}_member`, finance: `${run}_finance`, admin: `${run}_admin`, readOnly: `${run}_ro`,
  person: `${run}_person`, hidden: `${run}_hidden`, org: `${run}_org`, household: `${run}_household`,
  opp: `${run}_opp`, pledge: `${run}_pledge`, fy: `${run}_fy`,
};
const domain = `${run.replace(/_/g, "-")}.example`;
const viewer = (id: string, role: string): ChiefViewer => ({ id, role, email: `${id}@example.test`, displayName: id });
const member = viewer(ids.member, "team_member");
const finance = viewer(ids.finance, "finance");
const admin = viewer(ids.admin, "admin");

let seq = 0;
async function call(name: string, args: unknown, who: ChiefViewer = member) {
  const out = await handleChiefOfStaffRequest(
    { jsonrpc: "2.0", id: ++seq, method: "tools/call", params: { name, arguments: args } }, who,
  ) as { result?: { isError?: boolean; structuredContent?: any; content?: Array<{ text: string }> }; error?: { code: number } };
  return out;
}
async function ok(name: string, args: unknown, who: ChiefViewer = member) {
  const out = await call(name, args, who);
  if (out.error || out.result?.isError) throw new Error(`${name} failed: ${JSON.stringify(out)}`);
  return out.result!.structuredContent;
}
async function refused(name: string, args: unknown, who: ChiefViewer = member) {
  const out = await call(name, args, who);
  expect(out.error === undefined && out.result?.isError).toBe(true);
  return out.result!;
}
const created = { notes: [] as string[], households: [] as string[], people: [] as string[], orgs: [] as string[], tasks: [] as string[] };

let server: Server;
let url: string;

beforeAll(async () => {
  await db.insert(s.users).values([
    { id: ids.member, clerkId: `${ids.member}_clerk`, email: `${ids.member}@example.test`, role: "team_member", displayName: "Member" },
    { id: ids.finance, clerkId: `${ids.finance}_clerk`, email: `${ids.finance}@example.test`, role: "finance", displayName: "Finance" },
    { id: ids.admin, clerkId: `${ids.admin}_clerk`, email: `${ids.admin}@example.test`, role: "admin", displayName: "Admin" },
    { id: ids.readOnly, clerkId: `${ids.readOnly}_clerk`, email: `${ids.readOnly}@example.test`, role: "read_only", displayName: "Reader" },
  ]);
  await db.insert(s.people).values([
    { id: ids.person, fullName: `${run} Visible Person`, ownerUserId: ids.member },
    { id: ids.hidden, fullName: `${run} Secret Donor`, anonymous: true, ownerUserId: ids.admin },
  ]);
  await db.insert(s.emails).values([
    { id: `${run}_e1`, personId: ids.person, email: `visible@${domain}` },
    { id: `${run}_e2`, personId: ids.hidden, email: `secret@${domain}` },
  ]);
  await db.insert(s.organizations).values({ id: ids.org, name: `${run} Foundation`, website: `https://www.${domain}/about`, ownerUserId: ids.member });
  await db.insert(s.households).values({ id: ids.household, name: `${run} Household` });
  await db.insert(s.opportunitiesAndPledges).values([
    { id: ids.opp, name: `${run} Open Ask`, organizationId: ids.org, status: "open", stage: "in_conversation", askAmount: "1000.00", ownerUserId: ids.member },
    { id: ids.pledge, name: `${run} Hidden Pledge`, individualGiverPersonId: ids.hidden, status: "pledge", awardedAmount: "500.00",
      writtenPledge: true, pledgeCommittedAt: "2026-07-15", ownerUserId: ids.member, disbursementModel: "fixed_commitment" },
  ]);
  await db.insert(s.pledgeAllocations).values({ id: `${run}_alloc`, pledgeOrOpportunityId: ids.pledge, subAmount: "500.00", status: "committed" });
  await db.insert(s.pledgeExpectedPayments).values([
    { id: `${run}_pay1`, pledgeOrOpportunityId: ids.pledge, expectedDate: "2026-01-15", amount: "250.00" },
    { id: `${run}_pay2`, pledgeOrOpportunityId: ids.pledge, expectedDate: "2026-12-20", amount: "250.00" },
  ]);
  const { default: app } = await import("../app");
  server = app.listen(0);
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  const actors = [ids.member, ids.finance, ids.admin, ids.readOnly];
  await db.delete(s.auditLog).where(inArray(s.auditLog.actorUserId, actors));
  await db.execute(sql`DELETE FROM connector_request_deduplication WHERE actor_user_id = ANY(${actors})`).catch(() => undefined);
  await db.delete(s.notes).where(inArray(s.notes.authorUserId, actors));
  await db.delete(s.tasks).where(inArray(s.tasks.createdByUserId, actors));
  await db.delete(s.pledgeExpectedPayments).where(eq(s.pledgeExpectedPayments.pledgeOrOpportunityId, ids.pledge));
  await db.delete(s.pledgeAllocations).where(eq(s.pledgeAllocations.pledgeOrOpportunityId, ids.pledge));
  await db.delete(s.opportunitiesAndPledges).where(inArray(s.opportunitiesAndPledges.id, [ids.opp, ids.pledge]));
  const allPeople = [ids.person, ids.hidden, ...created.people];
  await db.delete(s.emails).where(inArray(s.emails.personId, allPeople));
  await db.delete(s.connectionEnthusiasmHistory).where(inArray(s.connectionEnthusiasmHistory.entityId, [...allPeople, ids.org, ...created.orgs]));
  await db.delete(s.people).where(inArray(s.people.id, allPeople));
  await db.delete(s.organizations).where(inArray(s.organizations.id, [ids.org, ...created.orgs]));
  await db.delete(s.households).where(inArray(s.households.id, [ids.household, ...created.households]));
  await db.delete(s.users).where(inArray(s.users.id, actors));
});

describe("connector tool registration", () => {
  it("lists lookups and everyday writes for every staff role, admin tools only for admins", () => {
    const names = (role: "admin" | "team_member" | "finance") => chiefToolsForRole(role).map((t) => t.name);
    for (const role of ["team_member", "finance"] as const) {
      expect(names(role)).toEqual(expect.arrayContaining([
        "search_records", "get_opportunity", "list_opportunities", "list_expected_payments",
        "list_action_items", "list_team_members", "list_lookups",
        "create_note", "update_note", "archive_note", "create_household", "add_household_member",
      ]));
      expect(names(role)).not.toContain("list_feedback");
      expect(names(role)).not.toContain("list_data_conversions");
    }
    expect(names("admin")).toContain("list_feedback");
  });
  it("finds every screen route the lookup tools call", () => {
    for (const [router, path] of [
      [searchRouter, "/search"], [opportunitiesRouter, "/opportunities-and-pledges"],
      [opportunitiesRouter, "/opportunities-and-pledges/:id"], [tasksRouter, "/tasks"], [usersRouter, "/users"],
      [notesRouter, "/notes"], [allocationsRouter, "/pledge-allocations"],
      [expectedPaymentsRouter, "/pledge-expected-payments"], [lookupsRouter, "/fundable-projects"],
    ] as const) expect(typeof findAppGet(router, path)).toBe("function");
  });
  it("refuses admin-only tools for a team member", async () => {
    expect((await call("list_feedback", {}, member)).error?.code).toBe(-32602);
  });
});

describe("lookup reads", () => {
  it("searches by name with anonymous names masked", async () => {
    const found = await ok("search_records", { query: run });
    const labels = found.rows.map((r: { label: string }) => r.label);
    expect(labels).toContain(`${run} Visible Person`);
    expect(labels.join(" ")).not.toContain("Secret Donor");
    expect(found.rows.find((r: { id: string }) => r.id === ids.org)).toMatchObject({ type: "organization", appLink: `/organizations/${ids.org}` });
    // The owner (an admin here) sees the real name.
    const asAdmin = await ok("search_records", { query: run }, admin);
    expect(asAdmin.rows.map((r: { label: string }) => r.label)).toContain(`${run} Secret Donor`);
  });
  it("finds a person by email and an organization by website domain, never revealing hidden identities", async () => {
    const byEmail = await ok("search_records", { query: `Visible@${domain}` });
    expect(byEmail).toMatchObject({ matchedBy: "email", rows: [{ id: ids.person, type: "person" }] });
    const secret = await ok("search_records", { query: `secret@${domain}` });
    expect(secret.matchedBy).not.toBe("email");
    expect(JSON.stringify(secret)).not.toContain("Secret Donor");
    expect(JSON.stringify(secret)).not.toContain(`secret@${domain}`);
    const byDomain = await ok("search_records", { query: `https://${domain}` });
    expect(byDomain.matchedBy).toBe("domain");
    expect(byDomain.rows.map((r: { id: string }) => r.id)).toEqual(expect.arrayContaining([ids.person, ids.org]));
  });
  it("reads one opportunity with its plan, and masks a hidden donor's pledge", async () => {
    const opp = await ok("get_opportunity", { id: ids.opp });
    expect(opp.opportunity).toMatchObject({ id: ids.opp, stage: "in_conversation" });
    expect(opp.appLink).toBe(`/opportunities/${ids.opp}`);
    const pledge = await ok("get_opportunity", { id: ids.pledge });
    expect(pledge.allocations).toHaveLength(1);
    expect(pledge.expectedPayments).toHaveLength(2);
    expect(JSON.stringify(pledge.opportunity)).not.toContain("Secret Donor");
  });
  it("lists the caller's opportunities by default and the team's on request", async () => {
    const mine = await ok("list_opportunities", { search: run });
    expect(mine.rows.map((r: { id: string }) => r.id)).toEqual(expect.arrayContaining([ids.opp, ids.pledge]));
    expect((await ok("list_opportunities", { search: run }, finance)).rows).toHaveLength(0);
    expect((await ok("list_opportunities", { search: run, owner: "anyone", status: ["open"] }, finance)).rows.map((r: { id: string }) => r.id)).toEqual([ids.opp]);
  });
  it("lists expected payments with overdue flags and masked donors", async () => {
    const due = await ok("list_expected_payments", { from: "2026-01-01", to: "2026-12-31", individualGiverPersonId: ids.hidden });
    expect(due.rows).toHaveLength(2);
    expect(due.rows[0]).toMatchObject({ id: `${run}_pay1`, overdue: true, pledgeId: ids.pledge, donorName: "Anonymous", pledgeName: "Anonymous" });
  });
  it("lists team members and allowed values", async () => {
    const team = await ok("list_team_members", {});
    expect(team.rows.find((u: { id: string }) => u.id === ids.member)).toMatchObject({ name: "Member", role: "team_member" });
    expect(team.rows[0]).not.toHaveProperty("extensionToken");
    const lookups = await ok("list_lookups", {});
    expect(lookups.opportunityStages).toContain("verbal_confirmation");
    expect(lookups.lossTypes).toEqual(["dormant", "lost"]);
    expect(Array.isArray(lookups.fundableProjects)).toBe(true);
  });
});

describe("notes and households", () => {
  it("creates, edits and archives a note with connector history", async () => {
    const note = await ok("create_note", { fields: { body: "Synthetic connector note", personIds: [ids.person], opportunityIds: [ids.opp] } });
    created.notes.push(note.id);
    expect(note.record).toMatchObject({ authorUserId: ids.member, personIds: [ids.person] });
    const edited = await ok("update_note", { id: note.id, fields: { body: "Edited", opportunityIds: [] } });
    expect(edited.record).toMatchObject({ body: "Edited", opportunityIds: [] });
    const archived = await ok("archive_note", { id: note.id });
    expect(archived.record.archivedAt).not.toBeNull();
    await refused("update_note", { id: note.id, fields: { body: "after archive" } });
    const history = await db.select().from(s.auditLog).where(eq(s.auditLog.entityId, note.id));
    expect(history.map((h) => h.action).sort()).toEqual(["archive", "create", "update"]);
    expect(history.every((h) => h.actorUserId === ids.member && h.metadata?.source === "chief-of-staff")).toBe(true);
  });
  it("refuses a note linked to an identity the caller cannot see", async () => {
    await refused("create_note", { fields: { body: "Should not save", personIds: [ids.hidden] } });
  });
  it("creates a household and moves a person in and out of it", async () => {
    const household = await ok("create_household", { fields: { name: `${run} New Household` } });
    created.households.push(household.id);
    expect(household.appLink).toBe(`/households/${household.id}`);
    const added = await ok("add_household_member", { personId: ids.person, householdId: household.id });
    expect(added.record.primaryHouseholdId).toBe(household.id);
    const wrong = await refused("remove_household_member", { personId: ids.person, householdId: ids.household });
    expect(wrong.structuredContent).toMatchObject({ error: "refused", status: 409 });
    const removed = await ok("remove_household_member", { personId: ids.person, householdId: household.id });
    expect(removed.record.primaryHouseholdId).toBeNull();
    const renamed = await ok("update_household", { id: household.id, fields: { active: false } });
    expect(renamed.record.active).toBe(false);
    const history = await db.select().from(s.auditLog).where(eq(s.auditLog.entityId, household.id));
    expect(history.every((h) => h.metadata?.source === "chief-of-staff")).toBe(true);
  });
});

describe("lost, dormant and reopen through update_opportunity", () => {
  it("needs a completion date to close, then reopens", async () => {
    await refused("update_opportunity", { id: ids.opp, fields: { lossType: "lost", lossReason: "Declined" } });
    const lost = await ok("update_opportunity", { id: ids.opp, fields: { lossType: "lost", lossReason: "Declined", actualCompletionDate: "2026-12-01" } });
    expect(lost.record).toMatchObject({ status: "lost", lossType: "lost" });
    const dormant = await ok("update_opportunity", { id: ids.opp, fields: { lossType: "dormant" } });
    expect(dormant.record.status).toBe("dormant");
    const reopened = await ok("update_opportunity", { id: ids.opp, fields: { lossType: null, actualCompletionDate: null } });
    expect(reopened.record).toMatchObject({ status: "open", lossType: null });
  });
});

describe("carry-over: server rules from the previous change", () => {
  it("task ownership: the creator owns an unassigned task and the owner cannot be cleared", async () => {
    const task = await ok("create_action_item", { fields: { title: "Synthetic owned task" } });
    created.tasks.push(task.id);
    expect(task.record.assigneeUserId).toBe(ids.member);
    await refused("update_action_item", { id: task.id, fields: { assigneeUserId: null } });
    const team = await ok("list_action_items", { owner: "me", search: "Synthetic owned task" });
    expect(team.rows.map((r: { id: string }) => r.id)).toContain(task.id);
  });
  it("duplicates: an existing email or website returns the existing record; confirmDistinct creates and is audited", async () => {
    const dupPerson = await refused("create_person", { fields: { fullName: "Someone Else", email: `VISIBLE@${domain}` } });
    expect(dupPerson.structuredContent).toMatchObject({ error: "duplicate_person", existing: { id: ids.person } });
    const hiddenDup = await refused("create_person", { fields: { fullName: "Someone Else", email: `secret@${domain}` } });
    expect(hiddenDup.structuredContent.existing.name).toBe("Anonymous");
    const distinct = await ok("create_person", { fields: { fullName: "Someone Else", email: `visible@${domain}`, confirmDistinct: true } });
    created.people.push(distinct.id);
    expect(distinct.record.emailNotAttached).toBe(true);
    const [audit] = await db.select().from(s.auditLog).where(and(eq(s.auditLog.entityId, distinct.id), eq(s.auditLog.action, "create")));
    expect(audit?.metadata).toMatchObject({ confirmDistinct: true });
    const dupOrg = await refused("create_organization", { fields: { name: "Other Org", website: `http://${domain}` } });
    expect(dupOrg.structuredContent).toMatchObject({ error: "duplicate_organization", existing: { id: ids.org } });
    const shared = await ok("create_organization", { fields: { name: `${run} Gmail Org`, website: "https://gmail.com" } });
    created.orgs.push(shared.id);
    const nameOnly = await ok("create_person", { fields: { fullName: `${run} Visible Person` } });
    created.people.push(nameOnly.id);
    expect(nameOnly.record.possibleDuplicates).toEqual(expect.arrayContaining([{ id: ids.person, name: `${run} Visible Person` }]));
    const hiddenName = await ok("create_person", { fields: { fullName: `${run} Secret Donor` } });
    created.people.push(hiddenName.id);
    expect(hiddenName.record.possibleDuplicates).toEqual([{ id: ids.hidden, name: "Anonymous" }]);
  });
  it("pledge totals: a finalized pledge refuses an unbalancing edit and accepts a balanced replacement", async () => {
    const unbalanced = await refused("update_pledge_expected_payment", { id: `${run}_pay2`, fields: { amount: "300.00" } });
    expect(unbalanced.structuredContent).toMatchObject({ error: "payment_schedule_total_mismatch" });
    const replaced = await ok("replace_pledge_expected_payments", { fields: { pledgeOrOpportunityId: ids.pledge, expectedPayments: [
      { pledgeOrOpportunityId: ids.pledge, expectedDate: "2026-01-15", amount: "200.00" },
      { pledgeOrOpportunityId: ids.pledge, expectedDate: "2026-12-20", amount: "300.00" },
    ] } });
    expect(replaced.record).toHaveLength(2);
    const [plan] = await db.select().from(s.auditLog).where(and(eq(s.auditLog.entityId, ids.pledge), eq(s.auditLog.entityType, "pledge_expected_payment_plan")));
    expect(plan?.metadata).toMatchObject({ source: "chief-of-staff" });
    const moved = await refused("update_pledge_allocation", { id: `${run}_alloc`, fields: { pledgeOrOpportunityId: ids.opp } });
    expect(moved.structuredContent).toMatchObject({ error: "pledge_parent_not_editable" });
  });
  it("requestId: a retry returns the first record and creates nothing", async () => {
    const requestId = `${run}_retry`;
    const first = await ok("create_action_item", { requestId, fields: { title: "Synthetic retried task" } });
    created.tasks.push(first.id);
    const second = await ok("create_action_item", { requestId, fields: { title: "Synthetic retried task" } });
    expect(second.id).toBe(first.id);
    expect(second.history.replayed).toBe(true);
    const rows = await db.select().from(s.tasks).where(eq(s.tasks.title, "Synthetic retried task"));
    expect(rows).toHaveLength(1);
  });
  it("read-only accounts are refused on screen writes; their saved views and feedback still work", async () => {
    const as = (clerkId: string) => async (path: string, method: string, body: unknown) => {
      const r = await fetch(url + path, { method, headers: { "content-type": "application/json", "x-test-clerk-id": clerkId }, body: JSON.stringify(body) });
      return r.status;
    };
    const reader = as(`${ids.readOnly}_clerk`);
    for (const [path, method, body] of [
      ["/api/people", "POST", { fullName: "Nope" }],
      [`/api/organizations/${ids.org}`, "PATCH", { name: "Nope" }],
      ["/api/opportunities-and-pledges", "POST", { name: "Nope" }],
      ["/api/tasks", "POST", { title: "Nope" }],
      ["/api/meeting-notes", "POST", { summary: "Nope", personIds: [ids.person] }],
      ["/api/pledge-expected-payments", "POST", { pledgeOrOpportunityId: ids.pledge, expectedDate: "2027-01-01", amount: "1.00" }],
    ] as const) expect(await reader(path, method, body)).toBe(403);
    expect(await reader("/api/saved-views", "POST", {})).not.toBe(403);
    expect(await reader("/api/feedback", "POST", {})).not.toBe(403);
    expect(await as(`${ids.member}_clerk`)("/api/tasks", "POST", { title: "Synthetic member HTTP task" })).toBe(201);
  });
});
