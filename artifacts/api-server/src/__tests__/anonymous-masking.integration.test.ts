import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

/**
 * End-to-end coverage for server-side anonymous-name masking on the
 * opportunities donor join (routes/opportunitiesAndPledges.ts ->
 * maskOppDonorRow). Seeds an anonymous organization owned by one team member
 * and an opportunity for it, then exercises both the list and detail endpoints
 * as three different viewers:
 *   - the record owner  -> sees the real org name
 *   - an admin          -> sees the real org name
 *   - another viewer    -> sees "Anonymous"
 * Also asserts the anonymous/owner helper alias columns never leak into the
 * JSON response.
 *
 * Like the gift-merge suite, the only seam mocked is the Clerk auth gate
 * (`requireAuth`); here it injects a *mutable* app user so each test can switch
 * viewers. All seeded rows use a unique run prefix and are cleaned up. Skips
 * automatically when no real DATABASE_URL is configured.
 */

const RAW_DB_URL = process.env.DATABASE_URL;
const HAS_DB =
  !!RAW_DB_URL && !/test:test@localhost:5432\/test/.test(RAW_DB_URL);

const RUN = `anonmask_${Date.now()}`;
const OWNER_ID = `${RUN}_owner`;
const OTHER_ID = `${RUN}_other`;
const ADMIN_ID = `${RUN}_admin`;
const ORG_ID = `${RUN}_org`;
const OPP_ID = `${RUN}_opp`;
const REAL_ORG_NAME = `Secret Foundation ${RUN}`;
const PERSON_ID = `${RUN}_person`;
const REAL_PERSON_NAME = "Hidden Patron";
const FY_ID = "fy2097";
const ENTITY_ID = `${RUN}_entity`;
const EVENT_ID = `${RUN}_event`;
const CAMPAIGN_ID = `${RUN}_campaign`;
const EMAIL_ID = `${RUN}_email`;
let tables: Db;
let createdFiscalYear = false;

// Mutable injected viewer so individual tests can change who is "logged in".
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
  opportunitiesAndPledges: Db["opportunitiesAndPledges"];
};
let eqFn: (typeof import("drizzle-orm"))["eq"];
let inArrayFn: (typeof import("drizzle-orm"))["inArray"];
let server: Server;
let baseUrl = "";

async function getJson(path: string): Promise<{ status: number; json: any }> {
  const res = await fetch(`${baseUrl}${path}`);
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

beforeAll(async () => {
  if (!HAS_DB) return;
  const dbMod = await import("@workspace/db");
  tables = dbMod;
  const drizzle = await import("drizzle-orm");
  db = dbMod.db;
  schema = {
    users: dbMod.users,
    organizations: dbMod.organizations,
    opportunitiesAndPledges: dbMod.opportunitiesAndPledges,
  };
  eqFn = drizzle.eq;
  inArrayFn = drizzle.inArray;

  await db.insert(schema.users).values([
    {
      id: OWNER_ID,
      clerkId: `clerk_${OWNER_ID}`,
      email: `${OWNER_ID}@wildflowerschools.org`,
      role: "team_member",
    },
    {
      id: OTHER_ID,
      clerkId: `clerk_${OTHER_ID}`,
      email: `${OTHER_ID}@wildflowerschools.org`,
      role: "team_member",
    },
    {
      id: ADMIN_ID,
      clerkId: `clerk_${ADMIN_ID}`,
      email: `${ADMIN_ID}@wildflowerschools.org`,
      role: "admin",
    },
  ]);
  await db.insert(schema.organizations).values({
    id: ORG_ID,
    name: REAL_ORG_NAME,
    anonymous: true,
    ownerUserId: OWNER_ID,
  });
  await db.insert(schema.opportunitiesAndPledges).values({
    id: OPP_ID,
    name: `Opp ${RUN}`,
    organizationId: ORG_ID,
  });
  const { people, emails, fiscalYears, entities, giftsAndPayments, giftAllocations,
    pledgeAllocations, stagedPayments, stripeStagedCharges, sourceLinks,
    calendarEvents, meetingNotes, newsletterContacts, newsletterCampaigns,
    newsletterEngagement } = tables;
  createdFiscalYear = (await db.insert(fiscalYears).values({
    id: FY_ID, label: "FY 2097", startDate: "2096-07-01", endDate: "2097-06-30",
  }).onConflictDoNothing().returning()).length > 0;
  await db.insert(entities).values({ id: ENTITY_ID, name: "Masking test recipient" });
  await db.insert(people).values({
    id: PERSON_ID, firstName: "Hidden", lastName: "Patron", fullName: REAL_PERSON_NAME,
    anonymous: true, ownerUserId: OWNER_ID,
  });
  await db.insert(emails).values({
    id: EMAIL_ID, personId: PERSON_ID, email: `${RUN}@example.net`,
  });
  await db.insert(emails).values({
    id: `${EMAIL_ID}_org`, organizationId: ORG_ID, email: `${RUN}_org@example.net`,
  });
  await db.insert(schema.opportunitiesAndPledges).values({
    id: `${OPP_ID}_person`, name: "Person opportunity", individualGiverPersonId: PERSON_ID,
    askAmount: "100", winProbability: "0.5",
  });
  await db.update(schema.opportunitiesAndPledges).set({ askAmount: "100", winProbability: "0.5" })
    .where(eqFn(schema.opportunitiesAndPledges.id, OPP_ID));
  for (const [suffix, donor] of [
    ["org", { organizationId: ORG_ID }], ["person", { individualGiverPersonId: PERSON_ID }],
  ] as const) {
    const opportunityId = suffix === "org" ? OPP_ID : `${OPP_ID}_person`;
    await db.insert(pledgeAllocations).values({
      id: `${RUN}_pa_${suffix}`, pledgeOrOpportunityId: opportunityId,
      subAmount: "100", grantYear: FY_ID, entityId: ENTITY_ID,
    });
    for (let i = 0; i < 2; i++) {
      const giftId = `${RUN}_gift_${suffix}_${i}`;
      await db.insert(giftsAndPayments).values({
        id: giftId, ...donor, amount: "100", dateReceived: "2097-01-10", name: "Test gift",
      });
      await db.insert(giftAllocations).values({
        id: `${giftId}_allocation`, giftId, subAmount: "100", grantYear: FY_ID, entityId: ENTITY_ID,
      });
    }
    await db.insert(stagedPayments).values({
      id: `${RUN}_staged_${suffix}`, realmId: RUN, qbEntityType: "sales_receipt",
      qbEntityId: suffix, amount: "100", dateReceived: "2097-01-10", ...donor,
      payerName: suffix === "org" ? REAL_ORG_NAME : REAL_PERSON_NAME,
    });
    await db.insert(stagedPayments).values({
      id: `${RUN}_queue_${suffix}`, realmId: RUN, qbEntityType: "sales_receipt",
      qbEntityId: `queue_${suffix}`, amount: "100", dateReceived: "2097-01-10", ...donor,
      payerName: suffix === "org" ? REAL_ORG_NAME : REAL_PERSON_NAME,
    });
    await db.insert(stripeStagedCharges).values({
      id: `${RUN}_charge_${suffix}`, stripeAccountId: RUN, grossAmount: "100", ...donor,
      payerName: suffix === "org" ? REAL_ORG_NAME : REAL_PERSON_NAME,
    });
    await db.insert(tables.donorboxDonations).values({
      id: `${RUN}_donation_${suffix}`, donationType: "stripe", stripeChargeId: `${RUN}_charge_${suffix}`,
      donorName: suffix === "org" ? REAL_ORG_NAME : REAL_PERSON_NAME, ...donor,
    });
    await db.insert(sourceLinks).values({
      id: `${RUN}_tie_${suffix}`, linkType: "charge_qb_tie", lifecycle: "confirmed",
      qbStagedPaymentId: `${RUN}_staged_${suffix}`, stripeChargeId: `${RUN}_charge_${suffix}`,
    });
  }
  await db.insert(calendarEvents).values({
    id: EVENT_ID, calendarUserId: OWNER_ID, gcalCalendarId: "primary", gcalEventId: EVENT_ID,
    startAt: new Date("2097-01-10T12:00:00Z"), attendeeEmails: [`${RUN}@example.net`],
  });
  await db.insert(meetingNotes).values({
    id: `${RUN}_note`, calendarEventId: EVENT_ID, creatorUserId: OWNER_ID,
    meetingDate: new Date("2097-01-10T12:00:00Z"),
    rawTranscript: "00:00:00.000 --> 00:00:02.000\nHidden Patron: Thank you.",
  });
  await db.insert(newsletterCampaigns).values({
    id: CAMPAIGN_ID, subject: "Test newsletter", sentAt: new Date(), sourceSheet: RUN,
  });
  await db.insert(newsletterContacts).values({
    normalizedEmail: `${RUN}@example.net`, email: `${RUN}@example.net`, emailId: EMAIL_ID,
    firstName: "Hidden", lastName: "Patron", sourceCurrentSubscriber: true,
  });
  await db.insert(newsletterEngagement).values({
    campaignId: CAMPAIGN_ID, normalizedEmail: `${RUN}@example.net`, email: `${RUN}@example.net`,
    emailId: EMAIL_ID, firstName: "Hidden", lastName: "Patron",
  });
  await db.insert(newsletterContacts).values({
    normalizedEmail: `${RUN}_org@example.net`, email: `${RUN}_org@example.net`, emailId: `${EMAIL_ID}_org`,
    firstName: REAL_ORG_NAME, sourceCurrentSubscriber: true,
  });
  await db.insert(newsletterEngagement).values({
    campaignId: CAMPAIGN_ID, normalizedEmail: `${RUN}_org@example.net`, email: `${RUN}_org@example.net`,
    emailId: `${EMAIL_ID}_org`, firstName: REAL_ORG_NAME,
  });

  const { default: app } = await import("../app");
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
}, 60_000);

afterAll(async () => {
  if (!HAS_DB) return;
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  const { like } = await import("drizzle-orm");
  for (const table of [tables.sourceLinks, tables.donorboxDonations, tables.newsletterCampaigns, tables.meetingNotes,
    tables.calendarEvents, tables.stripeStagedCharges, tables.stagedPayments,
    tables.giftAllocations, tables.giftsAndPayments, tables.pledgeAllocations]) {
    await db.delete(table).where(like(table.id, `${RUN}%`));
  }
  await db.delete(tables.newsletterContacts).where(eqFn(tables.newsletterContacts.normalizedEmail, `${RUN}@example.net`));
  await db.delete(tables.newsletterContacts).where(eqFn(tables.newsletterContacts.normalizedEmail, `${RUN}_org@example.net`));
  await db.delete(schema.opportunitiesAndPledges)
    .where(inArrayFn(schema.opportunitiesAndPledges.id, [OPP_ID, `${OPP_ID}_person`]));
  await db.delete(tables.emails).where(inArrayFn(tables.emails.id, [EMAIL_ID, `${EMAIL_ID}_org`]));
  await db.delete(tables.people).where(eqFn(tables.people.id, PERSON_ID));
  await db.delete(tables.entities).where(eqFn(tables.entities.id, ENTITY_ID));
  await db
    .delete(schema.opportunitiesAndPledges)
    .where(eqFn(schema.opportunitiesAndPledges.id, OPP_ID));
  if (createdFiscalYear) await db.delete(tables.fiscalYears).where(eqFn(tables.fiscalYears.id, FY_ID));
  await db
    .delete(schema.organizations)
    .where(eqFn(schema.organizations.id, ORG_ID));
  await db
    .delete(schema.users)
    .where(inArrayFn(schema.users.id, [OWNER_ID, OTHER_ID, ADMIN_ID]));
}, 60_000);

describe.skipIf(!HAS_DB)("anonymous donor masking on opportunities", () => {
  function assertNoHelperLeak(row: Record<string, unknown>) {
    expect(row).not.toHaveProperty("organizationAnonymous");
    expect(row).not.toHaveProperty("organizationOwnerUserId");
    expect(row).not.toHaveProperty("individualGiverAnonymous");
    expect(row).not.toHaveProperty("individualGiverOwnerUserId");
    expect(row).not.toHaveProperty("primaryContactAnonymous");
    expect(row).not.toHaveProperty("primaryContactOwnerUserId");
  }

  async function listRow() {
    const { status, json } = await getJson(
      `/api/opportunities-and-pledges?organizationId=${ORG_ID}`,
    );
    expect(status).toBe(200);
    const row = (json.data as Array<Record<string, unknown>>).find(
      (r) => r.id === OPP_ID,
    );
    expect(row, "seeded opportunity present in list").toBeDefined();
    return row!;
  }

  it("reveals the real org name to the owner (list + detail)", async () => {
    auth.current = { id: OWNER_ID, role: "team_member" };

    const row = await listRow();
    expect(row.organizationName).toBe(REAL_ORG_NAME);
    assertNoHelperLeak(row);

    const detail = await getJson(`/api/opportunities-and-pledges/${OPP_ID}`);
    expect(detail.status).toBe(200);
    expect(detail.json.organizationName).toBe(REAL_ORG_NAME);
    assertNoHelperLeak(detail.json);
  }, 30_000);

  it("reveals the real org name to an admin", async () => {
    auth.current = { id: ADMIN_ID, role: "admin" };

    const row = await listRow();
    expect(row.organizationName).toBe(REAL_ORG_NAME);
    assertNoHelperLeak(row);

    const detail = await getJson(`/api/opportunities-and-pledges/${OPP_ID}`);
    expect(detail.status).toBe(200);
    expect(detail.json.organizationName).toBe(REAL_ORG_NAME);
  }, 30_000);

  it("masks the org name to a non-owner non-admin (list + detail)", async () => {
    auth.current = { id: OTHER_ID, role: "team_member" };

    const row = await listRow();
    expect(row.organizationName).toBe("Anonymous");
    assertNoHelperLeak(row);

    const detail = await getJson(`/api/opportunities-and-pledges/${OPP_ID}`);
    expect(detail.status).toBe(200);
    expect(detail.json.organizationName).toBe("Anonymous");
    assertNoHelperLeak(detail.json);
  }, 30_000);
});

describe.skipIf(!HAS_DB)("anonymous masking across reports and operational readers", () => {
  const viewers = [
    { id: ADMIN_ID, role: "admin", visible: true },
    { id: OWNER_ID, role: "team_member", visible: true },
    { id: OTHER_ID, role: "finance", visible: false },
  ];
  for (const viewer of viewers) {
    it(`masks joined donor names consistently for ${viewer.role}`, async () => {
      auth.current = viewer;
      for (const path of [
        `/api/fiscal-year-breakdown/${FY_ID}?entityId=${ENTITY_ID}`,
        `/api/fiscal-year-report/${FY_ID}?category=revenue&entityId=${ENTITY_ID}`,
        "/api/financial-corrections",
        `/api/staged-payments/${RUN}_staged_org/gift-candidates`,
        `/api/staged-payments/${RUN}_staged_person/gift-candidates`,
        `/api/staged-payments/${RUN}_staged_org/gift-window`,
        "/api/staged-payments?queue=needs_review&limit=100",
        "/api/reconciliation/cards?queue=needs_review&limit=100",
        "/api/stripe-staged-charges?queue=needs_review&limit=100",
        `/api/reconciliation/cards/${RUN}_staged_org/lineage`,
        `/api/reconciliation/cards/${RUN}_staged_person/lineage`,
      ]) {
        const response = await getJson(path);
        if (path === "/api/financial-corrections" && viewer.role !== "admin") {
          expect(response.status).toBe(403);
          expect(JSON.stringify(response.json)).not.toContain(REAL_ORG_NAME);
          expect(JSON.stringify(response.json)).not.toContain(REAL_PERSON_NAME);
          continue;
        }
        expect(response.status, path).toBe(200);
        const body = JSON.stringify(response.json);
        const personOnly = path.includes("_staged_person/");
        const orgOnly = path.includes("_staged_org/") && (path.endsWith("/gift-candidates") || path.endsWith("/lineage"));
        expect(body, path).toContain(viewer.visible ? (personOnly ? REAL_PERSON_NAME : REAL_ORG_NAME) : "Anonymous");
        if (!personOnly) expect(body.includes(REAL_ORG_NAME), path).toBe(viewer.visible);
        // Donor-scoped candidates only return the organization; other readers contain both.
        if (!orgOnly) {
          expect(body.includes(REAL_PERSON_NAME), path).toBe(viewer.visible);
        }
      }
    }, 60_000);

    it(`masks every forecast cell for ${viewer.role}`, async () => {
      auth.current = viewer;
      const { getForecastMatrix, getGoalForecast } = await import("../lib/goalForecast");
      for (const forecast of [
        await getGoalForecast({ fiscalYearId: FY_ID, entityIds: [ENTITY_ID], viewer }),
        await getForecastMatrix({ currentFiscalYearId: FY_ID, nextFiscalYearId: "fy2098", entityIds: [ENTITY_ID], viewer }),
      ]) {
        const body = JSON.stringify(forecast);
        expect(body).toContain(viewer.visible ? REAL_ORG_NAME : "Anonymous");
        expect(body.includes(REAL_ORG_NAME)).toBe(viewer.visible);
        expect(body.includes(REAL_PERSON_NAME)).toBe(viewer.visible);
      }
      const { detectFinancialCorrections } = await import("../routes/financialCorrections");
      const corrections = JSON.stringify(await detectFinancialCorrections(100, viewer));
      expect(corrections).toContain(viewer.visible ? REAL_ORG_NAME : "Anonymous");
      expect(corrections.includes(REAL_ORG_NAME)).toBe(viewer.visible);
      expect(corrections.includes(REAL_PERSON_NAME)).toBe(viewer.visible);
      // These endpoints return metrics/record IDs, not donor display fields.
      for (const path of [
        `/api/projections-by-fy-entity?entityId=${ENTITY_ID}`,
        `/api/funding-arrivals-by-month?category=revenue&entityId=${ENTITY_ID}`,
      ]) {
        const response = await getJson(path);
        expect(response.status).toBe(200);
        if (!viewer.visible) {
          expect(JSON.stringify(response.json)).not.toContain(REAL_ORG_NAME);
          expect(JSON.stringify(response.json)).not.toContain(REAL_PERSON_NAME);
        }
      }
    }, 60_000);

    it(`masks calendar identities and newsletter name search for ${viewer.role}`, async () => {
      auth.current = viewer;
      const calendar = await getJson(`/api/calendar-events/${EVENT_ID}`);
      expect(calendar.status).toBe(200);
      expect(calendar.json.meetingAttendees[0].name).toBe(viewer.visible ? REAL_PERSON_NAME : "Anonymous");
      expect(calendar.json.transcriptAttendees[0].name).toBe(viewer.visible ? REAL_PERSON_NAME : "Anonymous");
      for (const path of [
        "/api/newsletter-contacts?audience=current_subscribers",
        `/api/newsletter-campaigns/${CAMPAIGN_ID}/engagement`,
      ]) {
        const result = await getJson(path);
        expect(result.status).toBe(200);
        const row = result.json.data.find((r: any) => r.email === `${RUN}@example.net`);
        expect(row.linkedRecordName).toBe(viewer.visible ? REAL_PERSON_NAME : "Anonymous");
        expect(row.firstName).toBe(viewer.visible ? "Hidden" : "Anonymous");
        const organization = result.json.data.find((r: any) => r.email === `${RUN}_org@example.net`);
        expect(organization.linkedRecordName).toBe(viewer.visible ? REAL_ORG_NAME : "Anonymous");
        expect(organization.firstName).toBe(viewer.visible ? REAL_ORG_NAME : "Anonymous");
        for (const search of ["Hidden", "Patron"]) {
          const filtered = await getJson(`${path}${path.includes("?") ? "&" : "?"}search=${search}`);
          expect(filtered.status).toBe(200);
          expect(filtered.json.data.some((r: any) => r.email === `${RUN}@example.net`)).toBe(viewer.visible);
        }
        const orgSearch = await getJson(`${path}${path.includes("?") ? "&" : "?"}search=${encodeURIComponent(REAL_ORG_NAME)}`);
        expect(orgSearch.status).toBe(200);
        expect(orgSearch.json.data.some((r: any) => r.email === `${RUN}_org@example.net`)).toBe(viewer.visible);
      }
      for (const path of ["/api/gifts-and-payments/export.csv", "/api/opportunities-and-pledges/export.csv"]) {
        const response = await fetch(`${baseUrl}${path}`);
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).toContain(viewer.visible ? REAL_ORG_NAME : "Anonymous");
        expect(text.includes(REAL_ORG_NAME)).toBe(viewer.visible);
        expect(text.includes(REAL_PERSON_NAME)).toBe(viewer.visible);
      }
      for (const name of [REAL_ORG_NAME, REAL_PERSON_NAME]) {
        const response = await getJson(`/api/staged-payments-donor-search?q=${encodeURIComponent(name)}`);
        expect(response.status).toBe(200);
        expect(response.json.data.some((r: any) => r.id === ORG_ID || r.id === PERSON_ID)).toBe(viewer.visible);
      }
    }, 30_000);

    it(`keeps JSON lists, name search and CSV exports consistent for ${viewer.role}`, async () => {
      auth.current = viewer;
      for (const [path, name] of [
        ["/api/organizations", REAL_ORG_NAME], ["/api/people", REAL_PERSON_NAME],
      ]) {
        const json = await getJson(`${path}?search=${encodeURIComponent(name)}`);
        expect(json.status).toBe(200);
        expect(json.json.data.length > 0).toBe(viewer.visible);
        const csv = await fetch(`${baseUrl}${path}/export.csv?search=${encodeURIComponent(viewer.visible ? name : "Anonymous")}`);
        expect(csv.status).toBe(200);
        const text = await csv.text();
        expect(text.includes(name)).toBe(viewer.visible);
        if (!viewer.visible) expect(text).toContain("Anonymous");
      }
    }, 30_000);
  }
});
