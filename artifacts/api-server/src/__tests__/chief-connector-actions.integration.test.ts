import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@workspace/db";
import * as s from "@workspace/db/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import { handleChiefOfStaffRequest } from "../routes/chiefOfStaffMcp";
import { chiefToolsForRole } from "../lib/chiefOfStaffToolAccess";
import { CHIEF_ACTIONS } from "../lib/chiefAppActions";
import { findAppRoute } from "../lib/chiefAppReads";
import type { ChiefViewer } from "../lib/chiefOfStaffRead";

const run = `chief_actions_${Date.now()}`;
const ids = {
  member: `${run}_member`, finance: `${run}_finance`, admin: `${run}_admin`,
  org: `${run}_org`, signed: `${run}_signed`, award: `${run}_award`,
  dupA: `${run}_dup_a`, dupB: `${run}_dup_b`, note: `${run}_note`, otherNote: `${run}_other_note`,
};
const viewer = (id: string, role: string): ChiefViewer => ({ id, role, email: `${id}@example.test`, displayName: id });
const member = viewer(ids.member, "team_member");
const finance = viewer(ids.finance, "finance");
const admin = viewer(ids.admin, "admin");

let seq = 0;
async function call(name: string, args: unknown, who: ChiefViewer) {
  return await handleChiefOfStaffRequest(
    { jsonrpc: "2.0", id: ++seq, method: "tools/call", params: { name, arguments: args } }, who,
  ) as { result?: { isError?: boolean; structuredContent?: any }; error?: { code: number } };
}
async function ok(name: string, args: unknown, who: ChiefViewer) {
  const out = await call(name, args, who);
  if (out.error || out.result?.isError) throw new Error(`${name} failed: ${JSON.stringify(out)}`);
  return out.result!.structuredContent;
}

const fundId = `${run}_fund`;

beforeAll(async () => {
  await db.insert(s.entities).values({ id: fundId, name: `${run} Fund` });
  await db.insert(s.users).values([
    { id: ids.member, clerkId: `${ids.member}_c`, email: `${ids.member}@example.test`, role: "team_member", displayName: "Member" },
    { id: ids.finance, clerkId: `${ids.finance}_c`, email: `${ids.finance}@example.test`, role: "finance", displayName: "Finance" },
    { id: ids.admin, clerkId: `${ids.admin}_c`, email: `${ids.admin}@example.test`, role: "admin", displayName: "Admin" },
  ]);
  await db.insert(s.organizations).values({ id: ids.org, name: `${run} Funder` });
  await db.insert(s.people).values([
    { id: ids.dupA, fullName: `${run} Duplicate` },
    { id: ids.dupB, fullName: `${run} Duplicate` },
  ]);
  await db.insert(s.opportunitiesAndPledges).values([
    { id: ids.signed, name: `${run} Signed`, organizationId: ids.org, status: "open", stage: "verbal_confirmation",
      askAmount: "1000.00", ownerUserId: ids.member, disbursementModel: "fixed_commitment" },
    { id: ids.award, name: `${run} Award`, organizationId: ids.org, status: "pledge", awardedAmount: "800.00",
      disbursementModel: "cost_reimbursement", writtenPledge: true, pledgeCommittedAt: "2026-08-01", ownerUserId: ids.member },
  ]);
  await db.insert(s.meetingNotes).values([
    { id: ids.note, creatorUserId: ids.member, title: `${run} meeting`, aiSummary: "Synthetic summary", meetingDate: new Date("2026-12-01T15:00:00Z"), organizationIds: [ids.org] },
    { id: ids.otherNote, creatorUserId: ids.admin, title: `${run} private`, aiSummary: "Not yours", meetingDate: new Date("2026-12-01T15:00:00Z"), organizationIds: [ids.org] },
  ]);
}, 60_000);

afterAll(async () => {
  const actors = [ids.member, ids.finance, ids.admin];
  await db.delete(s.auditLog).where(inArray(s.auditLog.actorUserId, actors));
  await db.delete(s.tasks).where(inArray(s.tasks.createdByUserId, actors));
  await db.delete(s.meetingNotes).where(inArray(s.meetingNotes.id, [ids.note, ids.otherNote]));
  for (const opp of [ids.signed, ids.award]) {
    await db.delete(s.pledgeExpectedPayments).where(eq(s.pledgeExpectedPayments.pledgeOrOpportunityId, opp));
    await db.delete(s.pledgeAllocations).where(eq(s.pledgeAllocations.pledgeOrOpportunityId, opp));
  }
  await db.execute(sql`DELETE FROM opportunity_stage_history WHERE opportunity_id = ANY(${[ids.signed, ids.award]})`).catch(() => undefined);
  await db.delete(s.opportunitiesAndPledges).where(inArray(s.opportunitiesAndPledges.id, [ids.signed, ids.award]));
  await db.delete(s.people).where(inArray(s.people.id, [ids.dupA, ids.dupB]));
  await db.delete(s.organizations).where(eq(s.organizations.id, ids.org));
  await db.delete(s.entities).where(eq(s.entities.id, fundId));
  await db.delete(s.users).where(inArray(s.users.id, actors));
});

describe("connector actions by role", () => {
  it("lists merges and duplicates for admins, award close for Finance, everyday actions for everyone", () => {
    const names = (role: "admin" | "team_member" | "finance") => chiefToolsForRole(role).map((t) => t.name);
    expect(names("team_member")).toEqual(expect.arrayContaining(["record_signed_pledge", "get_meeting_note", "apply_meeting_next_steps", "draft_follow_up", "goal_summary"]));
    expect(names("team_member")).not.toContain("close_award");
    expect(names("team_member")).not.toContain("merge_people");
    expect(names("finance")).toContain("close_award");
    expect(names("finance")).not.toContain("merge_people");
    expect(names("admin")).toEqual(expect.arrayContaining(["merge_people", "merge_organizations", "merge_opportunities", "merge_gifts", "find_duplicates", "revert_to_opportunity", "close_award"]));
  });
  it("finds every screen route the actions call", () => {
    for (const action of Object.values(CHIEF_ACTIONS)) {
      expect(typeof findAppRoute(action.router, action.method, action.path)).toBe("function");
    }
  });
  it("refuses a tool outside the caller's role", async () => {
    expect((await call("merge_people", { fields: { primaryId: ids.dupA, mergeIds: [ids.dupB] } }, member)).error?.code).toBe(-32602);
    expect((await call("close_award", { id: ids.award, fields: { closedAt: "2026-12-01", reason: "fully_collected" } }, member)).error?.code).toBe(-32602);
  });
});

describe("pledge actions", () => {
  it("records a signed pledge with a Drive link and a balanced plan, audited as the connector", async () => {
    const pledge = await ok("record_signed_pledge", { id: ids.signed, fields: {
      grantLetterUrl: "https://drive.google.com/file/d/synthetic/view", grantLetterFilename: "Signed letter.pdf",
      pledgeAmount: "1000.00", pledgeCommittedAt: "2026-12-01",
      allocations: [{ subAmount: "1000.00", status: "committed", entityId: fundId }],
      expectedPayments: [{ pledgeOrOpportunityId: ids.signed, expectedDate: "2027-01-15", amount: "1000.00" }],
    } }, member);
    expect(pledge).toMatchObject({ id: ids.signed, status: "pledge", pledgeCommittedAt: "2026-12-01" });
    const history = await db.select().from(s.auditLog).where(and(eq(s.auditLog.entityId, ids.signed), eq(s.auditLog.actorUserId, ids.member)));
    expect(history.length).toBeGreaterThan(0);
    expect(history.every((h) => h.metadata?.source === "chief-of-staff")).toBe(true);
  });
  it("lets an admin revert a pledge to an open opportunity", async () => {
    const reverted = await ok("revert_to_opportunity", { id: ids.signed, fields: { stage: "verbal_confirmation", reason: "Synthetic test revert" } }, admin);
    expect(reverted.status).toBe("open");
  });
  it("lets Finance close and reopen a cost-reimbursement award", async () => {
    const closed = await ok("close_award", { id: ids.award, fields: { closedAt: "2026-12-01", reason: "award_period_ended" } }, finance);
    expect(closed.awardClosedAt).toBe("2026-12-01");
    const reopened = await ok("reopen_award", { id: ids.award }, finance);
    expect(reopened.awardClosedAt).toBeNull();
    const history = await db.select().from(s.auditLog).where(and(eq(s.auditLog.entityId, ids.award), eq(s.auditLog.actorUserId, ids.finance)));
    expect(history.map((h) => h.metadata?.tool)).toEqual(expect.arrayContaining(["close_award", "reopen_award"]));
  });
});

describe("admin cleanup", () => {
  it("lists duplicates and merges a pair, with history", async () => {
    const found = await ok("find_duplicates", { type: "person", limit: 100 }, admin);
    expect(JSON.stringify(found)).toContain(ids.dupA);
    const merged = await ok("merge_people", { fields: { primaryId: ids.dupA, mergeIds: [ids.dupB] } }, admin);
    expect(merged).toMatchObject({ primaryId: ids.dupA, mergedIds: [ids.dupB] });
    const history = await db.select().from(s.auditLog).where(eq(s.auditLog.actorUserId, ids.admin));
    expect(history.some((h) => h.metadata?.tool === "merge_people")).toBe(true);
  });
});

describe("meeting-note actions", () => {
  it("reads and applies next steps only on notes the caller wrote or attended", async () => {
    const note = await ok("get_meeting_note", { id: ids.note }, member);
    expect(note.id).toBe(ids.note);
    const hidden = await call("get_meeting_note", { id: ids.otherNote }, member);
    expect(hidden.result?.isError).toBe(true);
    expect((await call("draft_follow_up", { id: ids.otherNote }, member)).result?.isError).toBe(true);
    const applied = await ok("apply_meeting_next_steps", { id: ids.note, fields: { proposals: [
      { id: "synthetic-step-1", kind: "task", title: "Synthetic follow-up task", assigneeUserId: ids.member, dueDate: "2026-12-20" },
    ] } }, member);
    const items = applied.actionItems as Array<{ title: string; promotedTaskId?: string }>;
    expect(items.some((i) => i.title === "Synthetic follow-up task")).toBe(true);
    const tasks = await db.select().from(s.tasks).where(eq(s.tasks.title, "Synthetic follow-up task"));
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.assigneeUserId).toBe(ids.member);
  });
});

describe("goal summary", () => {
  it("returns the Dashboard numbers", async () => {
    const summary = await ok("goal_summary", {}, member);
    expect(summary).toHaveProperty("counts");
  });
});
