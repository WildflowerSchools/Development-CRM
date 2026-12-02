import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { db } from "@workspace/db";
import {
  auditLog, calendarEvents, calendarEventInclusionRestores, emails, internalEmailDomains,
  networkSchoolEmailDomains, people, users,
} from "@workspace/db/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  isCrmMeeting, crmMeetingEligibleSql, crmMeetingVisibleSql,
  meetingAttendeesSql, meetingInclusionReviewSql,
} from "../lib/crmMeeting";
import domainsRouter from "../routes/networkSchoolEmailDomains";

const auth = vi.hoisted(() => ({ role: "admin", enabled: true, id: `network_domains_${Date.now()}` }));
vi.mock("../middlewares/requireAuth", () => ({
  requireAuth: (req: { appUser?: unknown }, res: express.Response, next: () => void) => {
    if (!auth.enabled) { res.sendStatus(401); return; }
    req.appUser = { id: auth.id, role: auth.role }; next();
  },
}));

const run = auth.id;
const schoolDomain = `${run.replaceAll("_", "-")}.school.example`;
const schoolPerson = `${run}_school`;
const externalPerson = `${run}_external`;
const personalEmail = `${run}@personal.example`;
const schoolEmail = `${run}@${schoolDomain}`;
const externalEmail = `${run}@funder.example`;
const ids = [schoolPerson, externalPerson];
const eventId = `${run}_event`;
const owner = `${run}@wildflowerschools.org`;
let server: Server;
let base: string;
let original: typeof networkSchoolEmailDomains.$inferSelect | undefined;
let internalBefore: unknown;
const request = (method = "GET", body?: unknown) => fetch(`${base}/network-school-email-domains`, {
  method, headers: { "content-type": "application/json" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

describe("admin network school domains, isolated from staff suppression", () => {
  beforeAll(async () => {
    [original] = await db.select().from(networkSchoolEmailDomains);
    internalBefore = await db.select().from(internalEmailDomains);
    await db.insert(users).values({ id: run, clerkId: run, email: owner, role: "admin" });
    await db.insert(people).values([
      { id: schoolPerson, firstName: "Network", lastName: "Guest" },
      { id: externalPerson, firstName: "External", lastName: "Guest" },
    ]);
    await db.insert(emails).values([
      { id: `${run}_personal`, personId: schoolPerson, email: personalEmail },
      { id: `${run}_school`, personId: schoolPerson, email: schoolEmail.toUpperCase() },
      { id: `${run}_external`, personId: externalPerson, email: externalEmail },
    ]);
    await db.insert(calendarEvents).values({ id: eventId, calendarUserId: run, gcalCalendarId: "primary",
      gcalEventId: eventId, crmAdmittedAt: new Date(), startAt: new Date("2099-12-01T12:00:00Z"), attendeeEmails: [personalEmail] });
    const app = express();
    app.use(express.json(), domainsRouter);
    server = app.listen(0);
    await new Promise<void>(resolve => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>(resolve => server?.close(() => resolve()));
    await db.delete(calendarEventInclusionRestores).where(eq(calendarEventInclusionRestores.restoredByUserId, run));
    await db.delete(calendarEvents).where(eq(calendarEvents.id, eventId));
    await db.delete(emails).where(inArray(emails.personId, ids));
    await db.delete(people).where(inArray(people.id, ids));
    await db.delete(auditLog).where(eq(auditLog.actorUserId, run));
    await db.delete(users).where(eq(users.id, run));
    if (original) {
      await db.insert(networkSchoolEmailDomains).values(original).onConflictDoUpdate({
        target: networkSchoolEmailDomains.id, set: { domains: original.domains, updatedAt: original.updatedAt },
      });
    } else await db.delete(networkSchoolEmailDomains).where(eq(networkSchoolEmailDomains.id, "singleton"));
  });
  it("requires authentication and admin role for both reads and writes", async () => {
    auth.enabled = false;
    expect((await request()).status).toBe(401);
    expect((await request("PUT", { domains: [] })).status).toBe(401);
    auth.enabled = true;
    for (const role of ["team_member", "finance", "read_only"]) {
      auth.role = role;
      expect((await request()).status).toBe(403);
      expect((await request("PUT", { domains: [] })).status).toBe(403);
    }
    auth.role = "admin";
  });
  it("never seeds on GET; validates, normalizes, deduplicates and audits admin edits", async () => {
    await db.delete(networkSchoolEmailDomains).where(eq(networkSchoolEmailDomains.id, "singleton"));
    expect(await (await request()).json()).toEqual({ domains: [], updatedAt: null });
    expect(await db.select().from(networkSchoolEmailDomains)).toHaveLength(0);
    for (const domains of [["@school.org"], ["https://school.org"], ["*.school.org"], ["bad_domain.org"], ["school"], ["-bad.org"], [""]]) {
      expect((await request("PUT", { domains })).status).toBe(400);
    }
    expect((await request("PUT", { domains: [], unexpected: true })).status).toBe(400);
    const response = await request("PUT", { domains: [schoolDomain.toUpperCase(), schoolDomain] });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ domains: [schoolDomain] });
    expect(await (await request()).json()).toMatchObject({ domains: [schoolDomain] });
    const history = await db.select().from(auditLog).where(and(
      eq(auditLog.actorUserId, run), eq(auditLog.entityType, "network_school_email_domains"),
    ));
    expect(history).toHaveLength(1);
    expect(history[0].changes).toEqual(expect.arrayContaining([expect.objectContaining({ field: "domains", to: [schoolDomain] })]));
    expect(await db.select().from(internalEmailDomains)).toEqual(internalBefore);
  });
  it("excludes ANY email on a listed school domain case-insensitively, while retaining the names line", async () => {
    const date = new Date("2099-12-01T12:00:00Z");
    expect(await isCrmMeeting([schoolEmail.toUpperCase()], owner, date)).toBe(false);
    // The invited email is personal, but another address on that person is school-owned.
    expect(await isCrmMeeting([personalEmail], owner, date)).toBe(false);
    const [row] = await db.select({
      eligible: crmMeetingEligibleSql(), attendees: meetingAttendeesSql(),
      visible: crmMeetingVisibleSql(), archived: meetingInclusionReviewSql(),
    }).from(calendarEvents).where(eq(calendarEvents.id, eventId));
    expect(row).toMatchObject({ eligible: false, visible: false, archived: true });
    expect(row.attendees).toEqual([expect.objectContaining({ personId: schoolPerson, name: "Network Guest" })]);
    expect(await isCrmMeeting([personalEmail, externalEmail], owner, date)).toBe(true);
  });
  it("matches exact domains, not subdomains or suffixes, and responds to admin removal", async () => {
    for (const domain of [`child.${schoolDomain}`, `not-${schoolDomain}`]) {
      expect((await request("PUT", { domains: [domain] })).status).toBe(200);
      expect(await isCrmMeeting([personalEmail], owner, new Date())).toBe(true);
    }
    expect((await request("PUT", { domains: [] })).status).toBe(200);
    expect(await isCrmMeeting([personalEmail], owner, new Date())).toBe(true);
    await request("PUT", { domains: [schoolDomain] });
  });
  it("honors persistent staff restores after subsequent calendar sync updates", async () => {
    await db.insert(calendarEventInclusionRestores).values({ physicalEventKey: eventId, restoredByUserId: run });
    await db.update(calendarEvents).set({ attendeeEmails: [personalEmail, "unlinked@outside.example"] })
      .where(eq(calendarEvents.id, eventId));
    const [row] = await db.select({ eligible: crmMeetingEligibleSql(), visible: crmMeetingVisibleSql(), archived: meetingInclusionReviewSql() })
      .from(calendarEvents).where(eq(calendarEvents.id, eventId));
    expect(row).toEqual({ eligible: false, visible: true, archived: false });
  });
  it("seeds 128 unique domains idempotently without undoing subsequent admin additions or removals", async () => {
    const migration = readFileSync(new URL("../../../../lib/db/migrations/0292_network_school_email_domains.sql", import.meta.url), "utf8");
    await db.transaction(async tx => {
      // No public settings are changed by this replay test.
      await tx.execute(sql`CREATE TEMP TABLE network_school_email_domains
        (id text PRIMARY KEY, domains text[], updated_at timestamp DEFAULT now()) ON COMMIT DROP`);
      await tx.execute(sql.raw(migration));
      const count = await tx.execute(sql`SELECT cardinality(domains)::int total,
        (SELECT count(DISTINCT d)::int FROM unnest(domains) d) distinct_total
        FROM network_school_email_domains WHERE id='singleton'`);
      expect(count.rows[0]).toEqual({ total: 128, distinct_total: 128 });
      await tx.execute(sql`UPDATE network_school_email_domains SET domains=ARRAY['custom.example'] WHERE id='singleton'`);
      await tx.execute(sql.raw(migration));
      expect((await tx.execute(sql`SELECT domains FROM network_school_email_domains`)).rows)
        .toEqual([{ domains: ["custom.example"] }]);
      await tx.execute(sql`UPDATE network_school_email_domains SET domains='{}'::text[] WHERE id='singleton'`);
      await tx.execute(sql.raw(migration));
      expect((await tx.execute(sql`SELECT domains FROM network_school_email_domains`)).rows).toEqual([{ domains: [] }]);
    });
  });
});
