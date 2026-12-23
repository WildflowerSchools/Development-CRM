/**
 * Importing a newly linked address re-reads the mailbox's skipped delivery
 * failures. One deleted from Gmail since then is passed over; any other fetch
 * error still fails the import so the queue retries it. Uses the real DB.
 * Skips with no DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@workspace/db";
import { emailSyncSkip, users } from "@workspace/db/schema";
import { eq } from "drizzle-orm";

const broken = vi.hoisted(() => new Set<string>());
vi.mock("../lib/gmail", async (importActual) => {
  const actual = await importActual<typeof import("../lib/gmail")>();
  return {
    ...actual,
    getMessage: vi.fn(async (_token: string, id: string) => {
      if (broken.has(id)) throw new Error("Gmail 500");
      throw new actual.GmailNotFoundError(`/messages/${id}`);
    }),
  };
});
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

const HAS_DB =
  !!process.env.DATABASE_URL &&
  !process.env.DATABASE_URL.includes("test:test@localhost:5432/test");
const OWNER = `backfilldeleted_${Date.now()}`;

describe.skipIf(!HAS_DB)("address import with deleted Gmail messages", () => {
  beforeAll(async () => {
    await db.insert(users).values({
      id: OWNER,
      clerkId: OWNER,
      email: `${OWNER}@wildflowerschools.org`,
    });
    await db.insert(emailSyncSkip).values(
      ["gone", "other"].map((name) => ({
        mailboxUserId: OWNER,
        gmailMessageId: `${OWNER}_${name}`,
        fromAddrs: ["mailer-daemon@googlemail.com"],
        subject: "Delivery Status Notification (Failure)",
      })),
    );
  });
  afterAll(async () => {
    await db.delete(users).where(eq(users.id, OWNER));
  });

  it("succeeds when the skipped messages no longer exist", async () => {
    const { backfillEmailAddressForUser } = await import("../lib/gmailBackfill");
    const outcome = await backfillEmailAddressForUser(OWNER, "sam@example.org");
    expect(outcome).toMatchObject({ ok: true, errors: 0, bounceMessages: 0 });
  });

  it("still fails on any other Gmail error", async () => {
    broken.add(`${OWNER}_other`);
    const { backfillEmailAddressForUser } = await import("../lib/gmailBackfill");
    const outcome = await backfillEmailAddressForUser(OWNER, "sam@example.org");
    expect(outcome).toMatchObject({ ok: false, errors: 1 });
  });
});
