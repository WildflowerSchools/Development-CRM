import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { eq, inArray } from "drizzle-orm";
import {
  db,
  emailMessages,
  emails,
  people,
  personSuppressionWindows,
  users,
} from "@workspace/db";
import emailMessagesRouter from "../routes/emailMessages";

const RUN = `email_feed_${Date.now()}`;
const USER_ID = `${RUN}_user`;
const ACTIVE_PERSON_ID = `${RUN}_active`;
const ARCHIVED_PERSON_ID = `${RUN}_archived`;
const STAFF_PERSON_ID = `${RUN}_staff`;
const SUPPRESSED_PERSON_ID = `${RUN}_suppressed`;
const ACTIVE_MESSAGE_ID = `${RUN}_active_message`;
const ARCHIVED_MESSAGE_ID = `${RUN}_archived_message`;
const STAFF_MESSAGE_ID = `${RUN}_staff_message`;
const SUPPRESSED_MESSAGE_ID = `${RUN}_suppressed_message`;
const NEWSLETTER_MESSAGE_ID = `${RUN}_newsletter_message`;
const SENT_AT = new Date("2026-12-09T12:00:00Z");

const auth = vi.hoisted(() => ({
  user: { id: "", role: "team_member", email: "" },
}));

vi.mock("../middlewares/requireAuth", () => ({
  requireAuth: (
    req: { appUser?: { id: string; role: string; email: string } },
    _res: unknown,
    next: () => void,
  ) => {
    req.appUser = auth.user;
    next();
  },
}));

let server: Server;
let baseUrl = "";

function message(
  id: string,
  subject: string,
  matchedPersonIds?: string[],
) {
  return {
    id,
    gmailMessageId: `${id}_gmail`,
    mailboxUserId: USER_ID,
    direction: "received" as const,
    sentAt: SENT_AT,
    subject,
    fromEmail: `${id}@outside.example`,
    matchedPersonIds,
  };
}

async function list(params: string) {
  const response = await fetch(`${baseUrl}/email-messages?${params}`);
  const body = await response.text();
  expect(response.status, body).toBe(200);
  return JSON.parse(body) as {
    data: Array<{ id: string }>;
    pagination: { total: number };
  };
}

describe("GET /email-messages crmMatchedOnly", () => {
  beforeAll(async () => {
    auth.user = {
      id: USER_ID,
      role: "team_member",
      email: `${RUN}@wildflowerschools.org`,
    };
    await db.insert(users).values({
      id: USER_ID,
      clerkId: `clerk_${USER_ID}`,
      email: auth.user.email,
      role: "team_member",
    });
    await db.insert(people).values([
      { id: ACTIVE_PERSON_ID, fullName: "Active Donor" },
      {
        id: ARCHIVED_PERSON_ID,
        fullName: "Archived Donor",
        archivedAt: new Date("2026-12-01T00:00:00Z"),
      },
      { id: STAFF_PERSON_ID, fullName: "Staff Match" },
      { id: SUPPRESSED_PERSON_ID, fullName: "Suppressed Match" },
    ]);
    await db.insert(emails).values({
      id: `${RUN}_staff_email`,
      personId: STAFF_PERSON_ID,
      email: `${RUN}_staff@wildflowerschools.org`,
    });
    await db.insert(personSuppressionWindows).values({
      id: `${RUN}_suppression`,
      personId: SUPPRESSED_PERSON_ID,
      startDate: new Date("2026-12-01T00:00:00Z"),
      endDate: new Date("2026-12-31T00:00:00Z"),
    });
    await db.insert(emailMessages).values([
      message(ACTIVE_MESSAGE_ID, "Active donor update", [ACTIVE_PERSON_ID]),
      message(ARCHIVED_MESSAGE_ID, "Archived donor update", [
        ARCHIVED_PERSON_ID,
      ]),
      message(STAFF_MESSAGE_ID, "Staff-only update", [STAFF_PERSON_ID]),
      message(SUPPRESSED_MESSAGE_ID, "Suppressed update", [
        SUPPRESSED_PERSON_ID,
      ]),
      message(NEWSLETTER_MESSAGE_ID, "Newsletter without CRM match"),
    ]);

    const app = express();
    app.use(express.json(), emailMessagesRouter);
    app.use(
      (
        error: Error,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => res.status(500).json({ error: error.message }),
    );
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 60_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db
      .delete(emailMessages)
      .where(
        inArray(emailMessages.id, [
          ACTIVE_MESSAGE_ID,
          ARCHIVED_MESSAGE_ID,
          STAFF_MESSAGE_ID,
          SUPPRESSED_MESSAGE_ID,
          NEWSLETTER_MESSAGE_ID,
        ]),
      );
    await db
      .delete(personSuppressionWindows)
      .where(eq(personSuppressionWindows.id, `${RUN}_suppression`));
    await db.delete(emails).where(eq(emails.id, `${RUN}_staff_email`));
    await db
      .delete(people)
      .where(
        inArray(people.id, [
          ACTIVE_PERSON_ID,
          ARCHIVED_PERSON_ID,
          STAFF_PERSON_ID,
          SUPPRESSED_PERSON_ID,
        ]),
      );
    await db.delete(users).where(eq(users.id, USER_ID));
  });

  it("shows only active, currently matchable CRM email and counts that filtered set", async () => {
    const result = await list("crmMatchedOnly=true&limit=20");
    expect(result.data.map((row) => row.id)).toEqual([ACTIVE_MESSAGE_ID]);
    expect(result.pagination.total).toBe(result.data.length);
  });

  it("applies the same scope before the global Feed search", async () => {
    const result = await list(
      `crmMatchedOnly=true&search=${encodeURIComponent("Newsletter")}`,
    );
    expect(result.data).toEqual([]);
    expect(result.pagination.total).toBe(0);
  });

  it("counts every match on each page and prefers the sent copy of a duplicate", async () => {
    const older = {
      ...message(`${RUN}_older`, "Older donor update", [ACTIVE_PERSON_ID]),
      sentAt: new Date(SENT_AT.getTime() - 86_400_000),
    };
    const copy = {
      ...message(`${RUN}_older_sent`, "Older donor update", [ACTIVE_PERSON_ID]),
      gmailMessageId: older.gmailMessageId,
      mailboxUserId: `${RUN}_other_user`,
      direction: "sent" as const,
      sentAt: older.sentAt,
    };
    await db.insert(users).values({
      id: copy.mailboxUserId,
      clerkId: `clerk_${copy.mailboxUserId}`,
      email: `${copy.mailboxUserId}@wildflowerschools.org`,
      role: "team_member",
    });
    try {
      await db.insert(emailMessages).values([older, copy]);
      const scope = `personId=${encodeURIComponent(ACTIVE_PERSON_ID)}&crmMatchedOnly=true&limit=1`;
      for (const [page, ids] of [
        [1, [ACTIVE_MESSAGE_ID]],
        [2, [copy.id]],
        [3, []],
      ] as const) {
        const result = await list(`${scope}&page=${page}`);
        expect(result.data.map((row) => row.id)).toEqual(ids);
        expect(result.pagination.total).toBe(2);
        // skipTotal returns the same rows, and stops counting after the page.
        const quick = await list(`${scope}&page=${page}&skipTotal=true`);
        expect(quick.data.map((row) => row.id)).toEqual(ids);
        expect(quick.pagination).toMatchObject({
          total: 2,
          totalIsMinimum: page === 1,
        });
      }
    } finally {
      await db.delete(emailMessages).where(inArray(emailMessages.id, [older.id, copy.id]));
      await db.delete(users).where(eq(users.id, copy.mailboxUserId));
    }
  });

  it("leaves explicit record-page scopes unchanged", async () => {
    const result = await list(
      `personId=${encodeURIComponent(ARCHIVED_PERSON_ID)}&limit=20`,
    );
    expect(result.data.map((row) => row.id)).toEqual([ARCHIVED_MESSAGE_ID]);
    expect(result.pagination.total).toBe(1);
  });
});
