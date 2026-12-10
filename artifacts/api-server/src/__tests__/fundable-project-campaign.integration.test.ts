import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { eq, inArray } from "drizzle-orm";

const RUN = `fundable_project_campaign_${Date.now()}`;
const USER_ID = `${RUN}_user`;
const PROJECT_ID = `${RUN}_project`;
const ORG_ID = `${RUN}_org`;

vi.mock("../middlewares/requireAuth", () => ({
  requireAuth: (
    req: { appUser?: unknown },
    _res: unknown,
    next: () => void,
  ) => {
    req.appUser = { id: USER_ID, role: "admin" };
    next();
  },
}));
vi.mock("@clerk/express", () => ({
  clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

let schema: typeof import("@workspace/db");
let server: Server;
let url: string;
const ids = {
  pledge: `${RUN}_pledge`,
  open: `${RUN}_open`,
  lost: `${RUN}_lost`,
  dormant: `${RUN}_dormant`,
  direct: `${RUN}_direct`,
  gift: `${RUN}_gift`,
  paidGift: `${RUN}_paid_gift`,
};

async function request(path: string, method = "GET", body?: unknown) {
  const response = await fetch(url + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
}

beforeAll(async () => {
  schema = await import("@workspace/db");
  await schema.db.insert(schema.users).values({
    id: USER_ID,
    clerkId: `${RUN}_clerk`,
    email: `${RUN}@example.test`,
    role: "admin",
  });
  await schema.db.insert(schema.organizations).values({ id: ORG_ID, name: "Campaign prospect" });
  await schema.db.insert(schema.fundableProjects).values({
    id: PROJECT_ID,
    name: "Chicago startup",
    fundraisingGoal: "120000",
  });
  await schema.db.insert(schema.opportunitiesAndPledges).values([
    { id: ids.pledge, organizationId: ORG_ID, ownerUserId: USER_ID, name: "Written pledge", status: "pledge", stage: "written_commitment", awardedAmount: "100" },
    { id: ids.open, organizationId: ORG_ID, ownerUserId: USER_ID, name: "Open ask", status: "open", stage: "cold_lead", askAmount: "200", winProbability: "0.5" },
    { id: ids.lost, organizationId: ORG_ID, ownerUserId: USER_ID, name: "Lost prospect", status: "lost", stage: "cold_lead", askAmount: "300", lossType: "lost" },
    { id: ids.dormant, organizationId: ORG_ID, ownerUserId: USER_ID, name: "Dormant prospect", status: "dormant", stage: "cold_lead", askAmount: "400", lossType: "dormant" },
    { id: ids.direct, organizationId: ORG_ID, ownerUserId: USER_ID, name: "Direct reimbursement", status: "pledge", stage: "written_commitment", awardedAmount: "50" },
  ]);
  await schema.db.insert(schema.pledgeAllocations).values([
    { id: `${RUN}_pa_pledge`, pledgeOrOpportunityId: ids.pledge, fundableProjectId: PROJECT_ID, subAmount: "100" },
    { id: `${RUN}_pa_open`, pledgeOrOpportunityId: ids.open, fundableProjectId: PROJECT_ID, subAmount: "200" },
    { id: `${RUN}_pa_lost`, pledgeOrOpportunityId: ids.lost, fundableProjectId: PROJECT_ID, subAmount: "300" },
    { id: `${RUN}_pa_dormant`, pledgeOrOpportunityId: ids.dormant, fundableProjectId: PROJECT_ID, subAmount: "400" },
    { id: `${RUN}_pa_direct`, pledgeOrOpportunityId: ids.direct, fundableProjectId: PROJECT_ID, subAmount: "50", reimbursementType: "direct" },
  ]);
  await schema.db.insert(schema.giftsAndPayments).values([
    { id: ids.gift, organizationId: ORG_ID, amount: "40" },
    { id: ids.paidGift, organizationId: ORG_ID, opportunityId: ids.pledge, amount: "25" },
  ]);
  await schema.db.insert(schema.giftAllocations).values([
    { id: `${RUN}_ga_received`, giftId: ids.gift, fundableProjectId: PROJECT_ID, subAmount: "40", countsTowardGoal: true },
    { id: `${RUN}_ga_paid`, giftId: ids.paidGift, fundableProjectId: PROJECT_ID, subAmount: "25", countsTowardGoal: true },
    { id: `${RUN}_ga_direct`, giftId: ids.gift, fundableProjectId: PROJECT_ID, subAmount: "10", countsTowardGoal: true, reimbursementType: "direct" },
  ]);
  const { default: app } = await import("../app");
  server = app.listen(0);
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!schema) return;
  await schema.db.delete(schema.notes).where(eq(schema.notes.authorUserId, USER_ID));
  await schema.db.delete(schema.tasks).where(eq(schema.tasks.createdByUserId, USER_ID));
  await schema.db.delete(schema.giftAllocations).where(inArray(schema.giftAllocations.giftId, [ids.gift, ids.paidGift]));
  await schema.db.delete(schema.giftsAndPayments).where(inArray(schema.giftsAndPayments.id, [ids.gift, ids.paidGift]));
  await schema.db.delete(schema.pledgeAllocations).where(inArray(schema.pledgeAllocations.pledgeOrOpportunityId, Object.values(ids).slice(0, 5)));
  await schema.db.delete(schema.opportunitiesAndPledges).where(inArray(schema.opportunitiesAndPledges.id, Object.values(ids).slice(0, 5)));
  await schema.db.delete(schema.fundableProjects).where(eq(schema.fundableProjects.id, PROJECT_ID));
  await schema.db.delete(schema.organizations).where(eq(schema.organizations.id, ORG_ID));
  await schema.db.delete(schema.users).where(eq(schema.users.id, USER_ID));
});

describe("fundable project campaign detail", () => {
  it("derives received, unpaid commitments, open ask, and weighted ask from allocation authorities", async () => {
    const response = await request(`/api/fundable-projects/${PROJECT_ID}/campaign`);
    expect(response.status).toBe(200);
    expect(Number(response.body.raised)).toBe(65);
    expect(Number(response.body.committed)).toBe(75);
    expect(Number(response.body.openAsk)).toBe(200);
    expect(Number(response.body.weightedOpenAsk)).toBe(100);
    expect(response.body.prospects.map((row: { opportunityId: string }) => row.opportunityId)).toEqual(
      expect.arrayContaining([ids.pledge, ids.open, ids.lost, ids.dormant, ids.direct]),
    );
  });

  it("returns direct project activity plus activity on the project's prospect opportunities", async () => {
    for (const [body, opportunityIds] of [
      ["Direct project note", undefined],
      ["Prospect note", [ids.open]],
      ["Unrelated note", [`${RUN}_unrelated`]],
    ] as const) {
      const response = await request("/api/notes", "POST", {
        body,
        fundableProjectIds: opportunityIds ? undefined : [PROJECT_ID],
        opportunityIds,
      });
      expect(response.status).toBe(201);
    }
    for (const [title, opportunityIds] of [
      ["Direct project task", undefined],
      ["Prospect task", [ids.open]],
      ["Unrelated task", [`${RUN}_unrelated`]],
    ] as const) {
      const response = await request("/api/tasks", "POST", {
        title,
        assigneeUserId: USER_ID,
        fundableProjectIds: opportunityIds ? undefined : [PROJECT_ID],
        opportunityIds,
      });
      expect(response.status).toBe(201);
    }
    const [notes, tasks] = await Promise.all([
      request(`/api/notes?fundableProjectId=${PROJECT_ID}`),
      request(`/api/tasks?fundableProjectId=${PROJECT_ID}`),
    ]);
    expect(notes.body.data.map((row: { body: string }) => row.body)).toEqual(
      expect.arrayContaining(["Direct project note", "Prospect note"]),
    );
    expect(notes.body.data.map((row: { body: string }) => row.body)).not.toContain("Unrelated note");
    expect(tasks.body.data.map((row: { title: string }) => row.title)).toEqual(
      expect.arrayContaining(["Direct project task", "Prospect task"]),
    );
    expect(tasks.body.data.map((row: { title: string }) => row.title)).not.toContain("Unrelated task");
  });
});
