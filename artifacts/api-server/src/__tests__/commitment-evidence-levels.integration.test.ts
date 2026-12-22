import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { deriveCommitmentEvidenceLevel } from "../lib/pledgeStage";

const RAW_DB_URL = process.env.DATABASE_URL;
const HAS_DB =
  !!RAW_DB_URL && !/test:test@localhost:5432\/test/.test(RAW_DB_URL);
const RUN = `commitment_evidence_${Date.now()}`;

const USER_ID = `${RUN}_member`;
const OTHER_USER_ID = `${RUN}_other`;
const ORG_ID = `${RUN}_org`;
const VERBAL_OPP = `${RUN}_verbal`;
const EMAIL_OPP = `${RUN}_email`;
const NO_COMMITMENT_OPP = `${RUN}_none`;
const LEGACY_OPP = `${RUN}_legacy`;
const SIGNED_OPP = `${RUN}_signed`;

const auth = vi.hoisted(() => ({
  current: { id: "", role: "team_member" } as { id: string; role: string },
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

vi.mock("@clerk/express", () => ({
  clerkMiddleware:
    () =>
    (_req: unknown, _res: unknown, next: () => void): void =>
      next(),
}));

type DbModule = typeof import("@workspace/db");
let db: DbModule["db"];
let schema: DbModule;
let eqFn: (typeof import("drizzle-orm"))["eq"];
let likeFn: (typeof import("drizzle-orm"))["like"];
let server: Server;
let baseUrl = "";

async function call(method: "GET" | "POST", path: string, body?: Record<string, unknown>) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return {
    status: response.status,
    json: (await response.json()) as Record<string, any>,
  };
}
const post = (path: string, body: Record<string, unknown>) => call("POST", path, body);
const get = (path: string) => call("GET", path);

const opp = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Opportunity ${id}`,
  organizationId: ORG_ID,
  askAmount: "1000.00",
  stage: "convince" as const,
  ...extra,
});

beforeAll(async () => {
  if (!HAS_DB) return;
  schema = await import("@workspace/db");
  const drizzle = await import("drizzle-orm");
  db = schema.db;
  eqFn = drizzle.eq;
  likeFn = drizzle.like;

  await db.insert(schema.users).values([
    { id: USER_ID, clerkId: `clerk_${USER_ID}`, email: `${USER_ID}@example.org`, role: "team_member", firstName: "Member" },
    { id: OTHER_USER_ID, clerkId: `clerk_${OTHER_USER_ID}`, email: `${OTHER_USER_ID}@example.org`, role: "team_member", firstName: "Other" },
  ]);
  await db.insert(schema.organizations).values({ id: ORG_ID, name: `Evidence org ${RUN}` });
  await db.insert(schema.entities).values({ id: `${RUN}_fund`, name: `Fund ${RUN}` });
  await db.insert(schema.opportunitiesAndPledges).values([
    opp(VERBAL_OPP),
    opp(EMAIL_OPP),
    opp(NO_COMMITMENT_OPP),
    opp(SIGNED_OPP),
    // A commitment recorded before evidence levels existed.
    opp(LEGACY_OPP, {
      stage: "verbal_confirmation",
      commitmentPath: "verbal_pledge",
      verbalCommitmentAt: "2026-10-01",
      awardedAmount: "1000.00",
    }),
  ]);

  auth.current = { id: USER_ID, role: "team_member" };
  const { default: app } = await import("../app");
  server = await new Promise<Server>((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  if (!HAS_DB) return;
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.delete(schema.auditLog).where(likeFn(schema.auditLog.entityId, `${RUN}%`));
  await db.delete(schema.commitmentEvidence).where(likeFn(schema.commitmentEvidence.opportunityId, `${RUN}%`));
  await db.delete(schema.auditLog).where(eqFn(schema.auditLog.entityType, "commitment_evidence")).catch(() => undefined);
  await db.delete(schema.pledgeExpectedPayments).where(likeFn(schema.pledgeExpectedPayments.pledgeOrOpportunityId, `${RUN}%`));
  await db.delete(schema.pledgeAllocations).where(likeFn(schema.pledgeAllocations.pledgeOrOpportunityId, `${RUN}%`));
  await db.delete(schema.opportunitiesAndPledges).where(likeFn(schema.opportunitiesAndPledges.id, `${RUN}%`));
  await db.delete(schema.entities).where(eqFn(schema.entities.id, `${RUN}_fund`));
  await db.delete(schema.organizations).where(eqFn(schema.organizations.id, ORG_ID));
  await db.delete(schema.users).where(likeFn(schema.users.id, `${RUN}%`));
}, 60_000);

describe("deriveCommitmentEvidenceLevel", () => {
  it("is null without a commitment, formal with a grant letter, else the strongest evidence", () => {
    expect(deriveCommitmentEvidenceLevel({ hasCommitment: false, grantLetterUrl: "https://x", evidenceLevels: ["verbal"] })).toBeNull();
    expect(deriveCommitmentEvidenceLevel({ hasCommitment: true, grantLetterUrl: "https://x", evidenceLevels: [] })).toBe("formal_agreement");
    expect(deriveCommitmentEvidenceLevel({ hasCommitment: true, grantLetterUrl: null, evidenceLevels: [] })).toBe("verbal");
    expect(deriveCommitmentEvidenceLevel({ hasCommitment: true, grantLetterUrl: null, evidenceLevels: ["informal_written", "verbal"] })).toBe("informal_written");
  });
});

describe.skipIf(!HAS_DB)("commitment evidence levels", () => {
  it("records a verbal yes heard by the person recording it by default", async () => {
    const result = await post(`/api/opportunities-and-pledges/${VERBAL_OPP}/record-verbal-commitment`, {
      commitmentPath: "verbal_pledge",
      verbalCommitmentAt: "2026-12-01",
      confirmedAmount: "1000.00",
    });
    expect(result.status).toBe(200);
    expect(result.json.commitmentEvidenceLevel).toBe("verbal");

    const detail = await get(`/api/opportunities-and-pledges/${VERBAL_OPP}`);
    expect(detail.json.commitmentEvidenceLevel).toBe("verbal");
    expect(detail.json.commitmentEvidence).toHaveLength(1);
    expect(detail.json.commitmentEvidence[0]).toMatchObject({
      level: "verbal",
      evidenceDate: "2026-12-01",
      heardByUserId: USER_ID,
      recordedByUserId: USER_ID,
    });
  });

  it("requires a link for an informal written yes and records it", async () => {
    const missing = await post(`/api/opportunities-and-pledges/${EMAIL_OPP}/record-verbal-commitment`, {
      commitmentPath: "written_pledge",
      verbalCommitmentAt: "2026-12-02",
      confirmedAmount: "1000.00",
      evidence: { level: "informal_written" },
    });
    expect(missing.status).toBe(400);
    expect(missing.json.error).toBe("evidence_link_required");

    const ok = await post(`/api/opportunities-and-pledges/${EMAIL_OPP}/record-verbal-commitment`, {
      commitmentPath: "written_pledge",
      verbalCommitmentAt: "2026-12-02",
      confirmedAmount: "1000.00",
      evidence: { level: "informal_written", evidenceUrl: "https://mail.example.org/thread/1", evidenceFilename: "Email yes" },
    });
    expect(ok.status).toBe(200);
    expect(ok.json.commitmentEvidenceLevel).toBe("informal_written");
  });

  it("moves a commitment up a level, keeps the history, and never moves it down", async () => {
    const heardBy = await post(`/api/opportunities-and-pledges/${VERBAL_OPP}/commitment-evidence`, {
      level: "verbal", evidenceDate: "2026-12-03", heardByUserId: `${RUN}_nobody`,
    });
    expect(heardBy.status).toBe(400);
    expect(heardBy.json.error).toBe("heard_by_user_not_found");

    const second = await post(`/api/opportunities-and-pledges/${VERBAL_OPP}/commitment-evidence`, {
      level: "verbal", evidenceDate: "2026-12-03", heardByName: "Board chair",
    });
    expect(second.status).toBe(200);

    const email = await post(`/api/opportunities-and-pledges/${VERBAL_OPP}/commitment-evidence`, {
      level: "informal_written", evidenceDate: "2026-12-04", evidenceUrl: "https://mail.example.org/thread/2",
    });
    expect(email.status).toBe(200);
    expect(email.json.commitmentEvidenceLevel).toBe("informal_written");

    const down = await post(`/api/opportunities-and-pledges/${VERBAL_OPP}/commitment-evidence`, {
      level: "verbal", evidenceDate: "2026-12-05", heardByUserId: OTHER_USER_ID,
    });
    expect(down.status).toBe(409);
    expect(down.json.error).toBe("evidence_weaker_than_current");

    const noName = await post(`/api/opportunities-and-pledges/${VERBAL_OPP}/commitment-evidence`, {
      level: "formal_agreement", evidenceDate: "2026-12-06", evidenceUrl: "https://drive.example.org/signed",
    });
    expect(noName.status).toBe(400);
    expect(noName.json.error).toBe("evidence_filename_required");

    const formal = await post(`/api/opportunities-and-pledges/${VERBAL_OPP}/commitment-evidence`, {
      level: "formal_agreement", evidenceDate: "2026-12-06",
      evidenceUrl: "https://drive.example.org/signed", evidenceFilename: "Signed agreement.pdf",
    });
    expect(formal.status).toBe(200);
    expect(formal.json.commitmentEvidenceLevel).toBe("formal_agreement");

    const detail = await get(`/api/opportunities-and-pledges/${VERBAL_OPP}`);
    expect(detail.json.grantLetterUrl).toBe("https://drive.example.org/signed");
    expect(detail.json.grantLetterFilename).toBe("Signed agreement.pdf");
    expect(detail.json.commitmentEvidence.map((e: { level: string }) => e.level)).toEqual([
      "verbal", "verbal", "informal_written", "formal_agreement",
    ]);
    expect(detail.json.commitmentEvidence[1].heardByName).toBe("Board chair");

    const audit = await db.select().from(schema.auditLog)
      .where(eqFn(schema.auditLog.entityType, "commitment_evidence"));
    expect(audit.filter((row) => (row.metadata as { opportunityId?: string } | null)?.opportunityId === VERBAL_OPP)).toHaveLength(3);
  });

  it("refuses evidence where no commitment is recorded", async () => {
    const result = await post(`/api/opportunities-and-pledges/${NO_COMMITMENT_OPP}/commitment-evidence`, {
      level: "verbal", evidenceDate: "2026-12-03",
    });
    expect(result.status).toBe(409);
    expect(result.json.error).toBe("commitment_required");
  });

  it("records a signed pledge as a formal agreement", async () => {
    const result = await post(`/api/opportunities-and-pledges/${SIGNED_OPP}/record-signed-pledge`, {
      grantLetterUrl: "https://drive.example.org/grant-letter",
      grantLetterFilename: "Grant letter.pdf",
      pledgeAmount: "1000.00",
      pledgeCommittedAt: "2026-12-07",
      allocations: [{ subAmount: "1000.00", entityId: `${RUN}_fund` }],
      expectedPayments: [{ pledgeOrOpportunityId: SIGNED_OPP, expectedDate: "2027-01-15", amount: "1000.00" }],
    });
    expect(result.json).toMatchObject({ commitmentEvidenceLevel: "formal_agreement" });
    expect(result.status).toBe(200);
    const detail = await get(`/api/opportunities-and-pledges/${SIGNED_OPP}`);
    expect(detail.json.commitmentEvidence).toHaveLength(1);
    expect(detail.json.commitmentEvidence[0]).toMatchObject({
      level: "formal_agreement",
      evidenceUrl: "https://drive.example.org/grant-letter",
    });
  });

  it("derives verbal for a commitment recorded before evidence levels", async () => {
    const { applyDerivedOppFields } = await import("../lib/pledgeStage");
    await applyDerivedOppFields(LEGACY_OPP);
    const [row] = await db.select().from(schema.opportunitiesAndPledges)
      .where(eqFn(schema.opportunitiesAndPledges.id, LEGACY_OPP));
    expect(row!.commitmentEvidenceLevel).toBe("verbal");
    const [none] = await db.select().from(schema.opportunitiesAndPledges)
      .where(eqFn(schema.opportunitiesAndPledges.id, NO_COMMITMENT_OPP));
    expect(none!.commitmentEvidenceLevel).toBeNull();
  });

  it("filters the worklists by level and counts them on the dashboard", async () => {
    const ids = async (worklist: string) => {
      const result = await get(`/api/opportunities-and-pledges?worklist=${worklist}&organizationId=${ORG_ID}&limit=100`);
      expect(result.status).toBe(200);
      return (result.json.data as Array<{ id: string }>).map((row) => row.id).sort();
    };
    expect(await ids("no_formal_agreement")).toEqual([EMAIL_OPP, LEGACY_OPP].sort());
    expect(await ids("commitment_informal_written")).toEqual([EMAIL_OPP]);
    expect(await ids("commitment_verbal")).toEqual([LEGACY_OPP]);
    expect(await ids("commitment_formal_agreement")).toEqual([SIGNED_OPP, VERBAL_OPP].sort());

    const summary = await get("/api/dashboard-summary");
    expect(summary.status).toBe(200);
    expect(summary.json.worklists).toEqual(expect.objectContaining({
      noFormalAgreement: expect.any(Number),
      commitmentVerbal: expect.any(Number),
      commitmentInformalWritten: expect.any(Number),
      commitmentFormalAgreement: expect.any(Number),
    }));
    expect(summary.json.worklists.verbalNoLetter).toBeUndefined();
    const revenue = summary.json.byFiscalYear[0].revenue;
    const levels = revenue.committedByEvidenceLevel;
    const sum = ["verbal", "informalWritten", "formalAgreement", "notRecorded"]
      .reduce((acc, key) => acc + Math.round(Number(levels[key]) * 100), 0);
    expect(sum).toBe(Math.round(Number(revenue.committed) * 100));
  });

  it("offers add_commitment_evidence to every role on the connector", async () => {
    const { chiefToolsForRole } = await import("../lib/chiefOfStaffToolAccess");
    for (const role of ["team_member", "finance", "admin"] as const) {
      const tools = chiefToolsForRole(role).map((tool: { name: string }) => tool.name);
      expect(tools).toContain("add_commitment_evidence");
      expect(tools).toContain("record_verbal_commitment");
    }
  });
});
