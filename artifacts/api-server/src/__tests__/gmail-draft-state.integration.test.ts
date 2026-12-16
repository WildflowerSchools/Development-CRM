import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { Request } from "express";
import { db } from "@workspace/db";
import {
  auditLog,
  emailMessages,
  emailSyncSkip,
  emailSyncState,
  people,
  users,
  type EmailSyncState,
} from "@workspace/db/schema";
import { and, eq } from "drizzle-orm";

// Unsent Gmail drafts never count as sent mail; superseded or discarded
// draft versions are retired instead of piling up; and the admin re-check
// repairs rows stored before the DRAFT flag existed.

const gmail = vi.hoisted(() => ({
  drafts: [] as string[],
  sent: [] as string[],
  labels: new Map<string, string[]>(),
  notFound: new Set<string>(),
  historyPages: [] as unknown[],
  fetched: [] as string[],
}));

vi.mock("../lib/gmail", async (importActual) => {
  const actual = await importActual<typeof import("../lib/gmail")>();
  return {
    ...actual,
    listMessageIds: vi.fn(async (_token: string, opts: { q?: string }) => {
      const ids = opts.q?.startsWith("in:drafts") ? gmail.drafts : gmail.sent;
      return { messages: ids.map((id) => ({ id, threadId: "t" })) };
    }),
    listHistory: vi.fn(async () => {
      const page = gmail.historyPages.shift();
      if (!page) throw new Error("test: no queued history page");
      return page;
    }),
    getMessage: vi.fn(async (_token: string, id: string) => {
      gmail.fetched.push(id);
      if (gmail.notFound.has(id)) throw new actual.GmailNotFoundError(`/messages/${id}`);
      return {
        id,
        threadId: "t",
        labelIds: gmail.labels.get(id) ?? [],
        snippet: "",
        internalDate: "0",
        payload: { headers: [], mimeType: "text/plain" },
      };
    }),
  };
});

const RUN = `gmaildraft_${Date.now()}`;
const OWNER = `${RUN}_owner`;
const PERSON = `${RUN}_person`;

vi.mock("../lib/googleTokenStore", async (importActual) => ({
  ...(await importActual<typeof import("../lib/googleTokenStore")>()),
  getValidGoogleAccessTokenForUser: vi.fn(async (userId: string) => ({
    userId,
    googleEmail: `${userId}@wildflowerschools.org`,
    accessToken: "token",
    scope: "scope",
    expiresAt: new Date(Date.now() + 3_600_000),
  })),
}));

const auth = vi.hoisted(() => ({ id: "", role: "admin", email: "" }));
vi.mock("../middlewares/requireAuth", () => ({
  requireAuth: (req: { appUser?: unknown }, _res: unknown, next: () => void) => {
    req.appUser = { ...auth };
    next();
  },
}));
vi.mock("@clerk/express", () => ({
  clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const HAS_DB =
  !!process.env.DATABASE_URL && !process.env.DATABASE_URL.includes("test:test@localhost:5432/test");

const id = (suffix: string) => `${RUN}_${suffix}`;
const OLD = new Date("2026-11-20T15:00:00Z");
const NEW = new Date("2026-12-10T15:00:00Z");

function row(
  suffix: string,
  extra: Partial<typeof emailMessages.$inferInsert> = {},
): typeof emailMessages.$inferInsert {
  return {
    id: id(suffix),
    gmailMessageId: id(suffix),
    gmailThreadId: id(`${suffix}_thread`),
    mailboxUserId: OWNER,
    direction: "sent",
    sentAt: OLD,
    subject: `Subject ${suffix}`,
    fromEmail: `${OWNER}@wildflowerschools.org`,
    toEmails: [`${RUN}@donor.example`],
    matchedPersonIds: [PERSON],
    ...extra,
  };
}

async function stored(suffix: string) {
  const [r] = await db
    .select({ isDraft: emailMessages.isDraft, removedAt: emailMessages.gmailRemovedAt })
    .from(emailMessages)
    .where(eq(emailMessages.id, id(suffix)));
  return r;
}

const fakeReq = { appUser: { id: "", role: "admin" } } as unknown as Request;

describe.skipIf(!HAS_DB)("Gmail draft state", () => {
  let server: Server;
  let base = "";

  beforeAll(async () => {
    auth.id = OWNER;
    auth.email = `${OWNER}@wildflowerschools.org`;
    (fakeReq as unknown as { appUser: { id: string } }).appUser.id = OWNER;
    await db.insert(users).values({
      id: OWNER,
      clerkId: OWNER,
      email: `${OWNER}@wildflowerschools.org`,
      role: "admin",
    });
    await db.insert(people).values({ id: PERSON, fullName: `Synthetic ${RUN}`, ownerUserId: OWNER });
    const { default: app } = await import("../app");
    server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  }, 60_000);

  beforeEach(async () => {
    gmail.drafts = [];
    gmail.sent = [];
    gmail.labels = new Map();
    gmail.notFound = new Set();
    gmail.historyPages = [];
    gmail.fetched = [];
    await db.delete(emailMessages).where(eq(emailMessages.mailboxUserId, OWNER));
    await db.delete(emailSyncSkip).where(eq(emailSyncSkip.mailboxUserId, OWNER));
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.delete(auditLog).where(eq(auditLog.entityId, OWNER));
    await db.delete(emailMessages).where(eq(emailMessages.mailboxUserId, OWNER));
    await db.delete(emailSyncSkip).where(eq(emailSyncSkip.mailboxUserId, OWNER));
    await db.delete(emailSyncState).where(eq(emailSyncState.mailboxUserId, OWNER));
    await db.delete(people).where(eq(people.id, PERSON));
    await db.delete(users).where(eq(users.id, OWNER));
  }, 30_000);

  it("keeps live drafts listed as drafts, hides removed draft versions, and leaves drafts out of AI signals", async () => {
    await db.insert(emailMessages).values([
      row("sent", { sentAt: NEW }),
      row("live_draft", { isDraft: true, sentAt: NEW }),
      row("old_version", { isDraft: true, sentAt: NEW, gmailRemovedAt: new Date() }),
    ]);
    const res = await fetch(`${base}/email-messages?personId=${PERSON}&limit=50`);
    expect(res.status).toBe(200);
    const listed = ((await res.json()) as { data: Array<{ id: string; isDraft: boolean }> }).data;
    expect(listed.map((r) => r.id).sort()).toEqual([id("live_draft"), id("sent")].sort());
    expect(listed.find((r) => r.id === id("live_draft"))?.isDraft).toBe(true);

    const { gatherTaskSignals } = await import("../lib/gatherTaskSignals");
    const signals = await gatherTaskSignals({ personId: PERSON });
    expect(signals?.recentEmails.map((e) => e.subject)).toEqual(["Subject sent"]);
  });

  it("retires a stored draft when Gmail deletes it and never fetches a deleted id", async () => {
    await db.insert(emailMessages).values([
      row("draft_v1", { isDraft: true, sentAt: NEW }),
      row("deleted_sent", { sentAt: NEW }),
    ]);
    gmail.historyPages = [
      {
        history: [
          { messagesDeleted: [{ message: { id: id("draft_v1"), threadId: "t" } }] },
          { messagesDeleted: [{ message: { id: id("deleted_sent"), threadId: "t" } }] },
          // Added and deleted inside the same window: a transient autosave.
          { messagesAdded: [{ message: { id: id("draft_v2"), threadId: "t" } }] },
          { messagesDeleted: [{ message: { id: id("draft_v2"), threadId: "t" } }] },
        ],
        historyId: "900",
      },
    ];
    const { runIncrementalPass } = await import("../lib/gmailSync");
    const state = { mailboxUserId: OWNER, lastHistoryId: "800" } as EmailSyncState;
    const report = {
      mode: "incremental" as const,
      candidates: 0, matched: 0, skipped: 0, errors: 0,
      attachments: 0, attachmentBytes: 0, bootstrapCompleted: true, finalHistoryId: null,
    };
    await runIncrementalPass(
      { userId: OWNER, googleEmail: `${OWNER}@wildflowerschools.org`, accessToken: "t", scope: "s", expiresAt: new Date() },
      state,
      report,
    );
    expect((await stored("draft_v1")).removedAt).not.toBeNull();
    // Deleted non-draft mail is left exactly as it was.
    expect(await stored("deleted_sent")).toEqual({ isDraft: false, removedAt: null });
    expect(gmail.fetched).not.toContain(id("draft_v2"));
    expect(report.errors).toBe(0);
  });

  it("re-check previews without writing, then repairs older rows and audit-logs them", async () => {
    await db.insert(emailMessages).values([
      // Stored as sent before Dec 2, but still sitting in Gmail Drafts.
      row("in_drafts"),
      // Stored as sent, not in Sent, Gmail labels say unsent draft.
      row("label_draft"),
      // Stored as sent, Gmail no longer has it: left alone, counted.
      row("gone"),
      // Really sent: in Gmail's Sent list, never re-read.
      row("real_sent"),
      // Stored draft that Gmail deleted (superseded version): retired.
      row("stale_draft", { isDraft: true }),
      // Stored draft that Gmail now shows as sent.
      row("now_sent", { isDraft: true }),
      // After the cutoff the DRAFT flag was already right; not re-read.
      row("recent_sent", { sentAt: NEW }),
    ]);
    await db.insert(emailSyncSkip).values({
      mailboxUserId: OWNER,
      gmailMessageId: id("skip_in_drafts"),
      fromAddrs: [`${OWNER}@wildflowerschools.org`],
      toAddrs: ["someone@else.example"],
      sentAt: OLD,
    });
    gmail.drafts = [id("in_drafts"), id("skip_in_drafts")];
    gmail.sent = [id("real_sent")];
    gmail.labels.set(id("label_draft"), ["DRAFT"]);
    gmail.labels.set(id("now_sent"), ["SENT"]);
    gmail.notFound.add(id("gone"));
    gmail.notFound.add(id("stale_draft"));

    const preview = await fetch(`${base}/admin/google-sync/gmail/draft-recheck`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dryRun: true }),
    });
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({
      dryRun: true,
      currentDrafts: 2,
      messagesMarkedDraft: 1,
      skipRowsMarkedDraft: 1,
      labelChecksMarkedDraft: 1,
      draftsRetired: 1,
      draftsMarkedSent: 1,
      goneLeftUnchanged: 1,
      remaining: 0,
      errors: 0,
    });
    expect(await stored("in_drafts")).toEqual({ isDraft: false, removedAt: null });
    expect(gmail.fetched).not.toContain(id("real_sent"));
    expect(gmail.fetched).not.toContain(id("recent_sent"));

    const { recheckMailboxDraftState } = await import("../lib/gmailDraftRecheck");
    const report = await recheckMailboxDraftState({ mailboxUserId: OWNER, dryRun: false, req: fakeReq });
    expect(report.messagesMarkedDraft + report.labelChecksMarkedDraft).toBe(2);
    expect((await stored("in_drafts")).isDraft).toBe(true);
    expect((await stored("label_draft")).isDraft).toBe(true);
    expect(await stored("gone")).toEqual({ isDraft: false, removedAt: null });
    expect(await stored("real_sent")).toEqual({ isDraft: false, removedAt: null });
    expect((await stored("stale_draft")).removedAt).not.toBeNull();
    expect(await stored("now_sent")).toEqual({ isDraft: false, removedAt: null });
    const [skip] = await db
      .select({ isDraft: emailSyncSkip.isDraft })
      .from(emailSyncSkip)
      .where(and(eq(emailSyncSkip.mailboxUserId, OWNER), eq(emailSyncSkip.gmailMessageId, id("skip_in_drafts"))));
    expect(skip.isDraft).toBe(true);

    const audits = await db
      .select({ metadata: auditLog.metadata })
      .from(auditLog)
      .where(and(eq(auditLog.entityId, OWNER), eq(auditLog.entityType, "email_draft_recheck")));
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata).toMatchObject({
      markedDraftMessageIds: expect.arrayContaining([id("in_drafts"), id("label_draft")]),
      retiredDraftMessageIds: [id("stale_draft")],
      markedSentMessageIds: [id("now_sent")],
    });

    // Running again finds nothing left to change.
    const again = await recheckMailboxDraftState({ mailboxUserId: OWNER, dryRun: false, req: fakeReq });
    expect(again).toMatchObject({ messagesMarkedDraft: 0, labelChecksMarkedDraft: 0, draftsRetired: 0, draftsMarkedSent: 0 });
  });

  it("counts neither drafts nor draft skip headers as mail the owner sent", async () => {
    await db.insert(emailMessages).values([row("draft_to_donor", { isDraft: true, sentAt: new Date() })]);
    await db.insert(emailSyncSkip).values({
      mailboxUserId: OWNER,
      gmailMessageId: id("draft_skip"),
      fromAddrs: [`${OWNER}@wildflowerschools.org`],
      toAddrs: [`${RUN}.stranger@outside.example`],
      sentAt: new Date(),
      isDraft: true,
    });
    // Control: a real sent header to someone outside the CRM is listed.
    await db.insert(emailSyncSkip).values({
      mailboxUserId: OWNER,
      gmailMessageId: id("real_skip"),
      fromAddrs: [`${OWNER}@wildflowerschools.org`],
      toAddrs: [`${RUN}.real@outside.example`],
      sentAt: new Date(),
    });
    const res = await fetch(`${base}/correspondents/unrecognized?days=30&minMessages=1`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain(`${RUN}.real@outside.example`);
    expect(text).not.toContain(`${RUN}.stranger@outside.example`);
    expect(text).not.toContain(`${RUN}@donor.example`);
  });

  it("rejects the re-check for non-admins", async () => {
    auth.role = "team_member";
    try {
      const res = await fetch(`${base}/admin/google-sync/gmail/draft-recheck`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dryRun: true }),
      });
      expect(res.status).toBe(403);
    } finally {
      auth.role = "admin";
    }
  });
});
