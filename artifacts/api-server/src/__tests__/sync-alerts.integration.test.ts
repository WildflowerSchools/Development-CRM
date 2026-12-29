/**
 * The owner hears about a sync that has not worked for a day: once, then
 * weekly, by email or as a CRM task. Mocks Gmail; uses the real DB. Skips with
 * no DATABASE_URL.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const RAW_DB_URL = process.env.DATABASE_URL;
const HAS_DB =
  !!RAW_DB_URL && !/test:test@localhost:5432\/test/.test(RAW_DB_URL);

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  grant: vi.fn(),
  jobs: new Set<string>(),
}));
vi.mock("../lib/gmailSend", () => ({ sendRawMessage: mocks.send }));
vi.mock("../lib/googleTokenStore", () => ({
  getValidGoogleAccessTokenForUser: mocks.grant,
}));
vi.mock("../lib/backgroundJobs", () => ({
  isBackgroundJobRegistered: (name: string) => mocks.jobs.has(name),
  scheduleBackgroundJob: vi.fn(),
}));

const RUN = `syncalert_${Date.now()}`;
const STAFF = `${RUN}_staff`;
const OWNER_EMAIL = "matthew.kramer@wildflowerschools.org";
const HOUR = 60 * 60_000;
const START = Date.now();
const at = (hours: number) => new Date(START + hours * HOUR);

describe.skipIf(!HAS_DB)("sync alerts", () => {
  let dbMod: typeof import("@workspace/db");
  let orm: typeof import("drizzle-orm");
  let lib: typeof import("../lib/syncAlerts");
  let ownerId: string;

  const emails = () =>
    mocks.send.mock.calls
      .map(([, raw]) => {
        const [headers, body] = Buffer.from(raw as string, "base64url")
          .toString("utf8")
          .split("\r\n\r\n");
        return `${headers}\n${Buffer.from(body!, "base64").toString("utf8")}`;
      })
      .filter((message) => message.includes(RUN));
  const gmail = (values: { lastSyncedAt: Date; lastError: string | null }) =>
    dbMod.db
      .insert(dbMod.emailSyncState)
      .values({ mailboxUserId: STAFF, ...values })
      .onConflictDoUpdate({
        target: dbMod.emailSyncState.mailboxUserId,
        set: values,
      });
  const calendar = (lastSyncedAt: Date) =>
    dbMod.db
      .insert(dbMod.calendarSyncState)
      .values({ calendarUserId: STAFF, lastSyncedAt })
      .onConflictDoUpdate({
        target: dbMod.calendarSyncState.calendarUserId,
        set: { lastSyncedAt },
      });
  /** A check `hours` in, with the calendar healthy and Gmail as given. */
  const check = async (hours: number, gmailError: string | null) => {
    await gmail({ lastSyncedAt: at(hours), lastError: gmailError });
    await calendar(at(hours));
    await lib.checkSyncAlerts(at(hours));
  };

  beforeAll(async () => {
    dbMod = await import("@workspace/db");
    orm = await import("drizzle-orm");
    lib = await import("../lib/syncAlerts");
    await dbMod.db
      .insert(dbMod.users)
      .values([{ id: STAFF, clerkId: STAFF, email: `${STAFF}@example.org` }]);
    await dbMod.db
      .insert(dbMod.users)
      .values({
        id: `${RUN}_owner`,
        clerkId: `${RUN}_owner`,
        email: OWNER_EMAIL,
      })
      .onConflictDoNothing();
    const [owner] = await dbMod.db
      .select()
      .from(dbMod.users)
      .where(orm.eq(dbMod.users.email, OWNER_EMAIL));
    ownerId = owner!.id;
    await dbMod.db
      .insert(dbMod.googleOauthTokens)
      .values({ userId: STAFF, grantedAt: at(-1000) });
  });

  beforeEach(async () => {
    mocks.jobs.clear();
    mocks.jobs.add("google_sync");
    mocks.send.mockReset().mockResolvedValue({ id: "m", threadId: "t" });
    mocks.grant.mockReset().mockResolvedValue({
      userId: ownerId,
      googleEmail: OWNER_EMAIL,
      accessToken: "token",
      scope: "openid https://www.googleapis.com/auth/gmail.send",
    });
    await dbMod.db.delete(dbMod.syncAlerts);
  });

  afterAll(async () => {
    await dbMod.db.delete(dbMod.syncAlerts);
    await dbMod.db
      .delete(dbMod.tasks)
      .where(orm.like(dbMod.tasks.description, `%${RUN}%`));
    // Cascades to the grant and the sync state.
    await dbMod.db
      .delete(dbMod.users)
      .where(orm.like(dbMod.users.id, `${RUN}%`));
  });

  it("emails once after a day of failures, then weekly until it works", async () => {
    await check(0, "invalid_grant <expired>");
    await check(23, "invalid_grant <expired>");
    expect(emails()).toHaveLength(0);

    await check(24, "invalid_grant <expired>");
    expect(emails()).toHaveLength(1);
    expect(emails()[0]).toContain(`To: ${OWNER_EMAIL}`);
    expect(emails()[0]).toContain(`Gmail for ${STAFF}@example.org`);
    expect(emails()[0]).toContain("invalid_grant &lt;expired&gt;");
    expect(emails()[0]).not.toContain("Google Calendar for");

    await check(25, "invalid_grant <expired>");
    await check(24 + 7 * 24 - 1, "invalid_grant <expired>");
    expect(emails()).toHaveLength(1);
    await check(24 + 7 * 24, "invalid_grant <expired>");
    expect(emails()).toHaveLength(2);
  });

  it("starts the day over when a run succeeds in between", async () => {
    await check(0, "timeout");
    await check(12, null);
    await check(13, "timeout");
    await check(30, "timeout");
    expect(emails()).toHaveLength(0);
    await check(37, "timeout");
    expect(emails()).toHaveLength(1);
  });

  it("reports a sync that stopped running without an error", async () => {
    await gmail({ lastSyncedAt: at(-25), lastError: null });
    await calendar(at(0));
    await lib.checkSyncAlerts(at(0));
    expect(emails()).toHaveLength(1);
    expect(emails()[0]).toContain("left no error");
  });

  it("ignores syncs that are switched off", async () => {
    mocks.jobs.clear();
    await check(0, "timeout");
    await check(48, "timeout");
    expect(await lib.readSyncHealth()).toEqual([]);
    expect(emails()).toHaveLength(0);
  });

  it("keeps counting through a nightly run in progress", async () => {
    mocks.jobs.clear();
    mocks.jobs.add("school_sync");
    const schools = (
      lastStatus: string,
      lastError: string | null,
      finishedAt: Date,
    ) => {
      const set = { lastStatus, lastError, lastRunFinishedAt: finishedAt };
      return dbMod.db
        .insert(dbMod.schoolSyncState)
        .values({ id: dbMod.SCHOOL_SYNC_STATE_ID, ...set })
        .onConflictDoUpdate({ target: dbMod.schoolSyncState.id, set });
    };
    await schools("error", `${RUN} first`, at(0));
    await lib.checkSyncAlerts(at(0));
    await schools("running", null, at(0));
    await lib.checkSyncAlerts(at(24));
    expect(emails()).toHaveLength(0);
    // The run in progress did not reset the clock.
    await schools("error", `${RUN} second`, at(24));
    await lib.checkSyncAlerts(at(28));
    expect(emails()).toHaveLength(1);
    expect(emails()[0]).toContain("Schools (Airtable)");
    await dbMod.db.delete(dbMod.schoolSyncState);
  });

  it("leaves the owner a task when the email can't go out", async () => {
    mocks.grant.mockRejectedValue(new Error("invalid_grant"));
    await check(0, "timeout");
    await check(24, "timeout");
    await check(25, "timeout");
    const left = await dbMod.db
      .select()
      .from(dbMod.tasks)
      .where(orm.like(dbMod.tasks.description, `%${RUN}%`));
    expect(emails()).toHaveLength(0);
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ assigneeUserId: ownerId, status: "open" });
  });

  it("counts a QuickBooks outage from its last successful sync", async () => {
    mocks.jobs.clear();
    mocks.jobs.add("quickbooks_sync");
    const realmId = `${RUN}_realm`;
    await dbMod.db.insert(dbMod.quickbooksConnections).values({
      realmId,
      grantedAt: at(-1),
      lastSyncedAt: at(-1),
      lastError: `${RUN} refresh token rejected`,
    });
    try {
      await lib.checkSyncAlerts(at(0));
      await lib.checkSyncAlerts(at(22));
      expect(emails()).toHaveLength(0);
      await lib.checkSyncAlerts(at(23));
      expect(emails()).toHaveLength(1);
      expect(emails()[0]).toContain("QuickBooks has not synced");
    } finally {
      await dbMod.db
        .delete(dbMod.quickbooksConnections)
        .where(orm.eq(dbMod.quickbooksConnections.realmId, realmId));
    }
  });
});
