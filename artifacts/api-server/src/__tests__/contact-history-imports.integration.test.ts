/**
 * The contact history import work list: queued with the address, run one at a
 * time, and still there after an API restart. Mocks the Google importers; uses
 * the real DB. Skips with no DATABASE_URL.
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

const importers = vi.hoisted(() => ({ gmail: vi.fn(), calendar: vi.fn() }));
vi.mock("../lib/gmailBackfill", () => ({
  backfillEmailAddressForUser: importers.gmail,
}));
vi.mock("../lib/calendarSync", () => ({
  backfillCalendarAddressForUser: importers.calendar,
}));

const RUN = `histimport_${Date.now()}`;
const STAFF = [`${RUN}_staff_a`, `${RUN}_staff_b`];
const address = (name: string) => `${name}.${RUN}@example.org`;

describe.skipIf(!HAS_DB)("contact history imports", () => {
  let dbMod: typeof import("@workspace/db");
  let orm: typeof import("drizzle-orm");
  let lib: typeof import("../lib/contactHistoryBackfill");
  let running = 0;
  let maxRunning = 0;
  let finished: string[] = [];

  /** Records this run's imports only; other test files may queue their own. */
  const importer =
    (source: string) => async (userId: string, emailAddress: string) => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running--;
      if (emailAddress.includes(RUN)) {
        finished.push(`${emailAddress} ${userId} ${source}`);
      }
      return { ok: true, errors: 0 };
    };

  const link = (emailAddress: string) =>
    dbMod.db.transaction((tx) =>
      lib.enqueueContactHistoryImports(tx, emailAddress),
    );
  const rowsFor = (emailAddress: string) =>
    dbMod.db
      .select()
      .from(dbMod.contactHistoryImports)
      .where(orm.eq(dbMod.contactHistoryImports.emailAddress, emailAddress));
  const retryNow = (emailAddress: string) =>
    dbMod.db
      .update(dbMod.contactHistoryImports)
      .set({ nextAttemptAt: orm.sql`now()` })
      .where(orm.eq(dbMod.contactHistoryImports.emailAddress, emailAddress));

  beforeAll(async () => {
    dbMod = await import("@workspace/db");
    orm = await import("drizzle-orm");
    lib = await import("../lib/contactHistoryBackfill");
    await dbMod.db
      .insert(dbMod.users)
      .values(
        STAFF.map((id) => ({ id, clerkId: id, email: `${id}@example.org` })),
      );
    await dbMod.db
      .insert(dbMod.googleOauthTokens)
      .values(STAFF.map((userId) => ({ userId })));
  });

  afterAll(async () => {
    // Cascades to the grants and the work list.
    await dbMod.db
      .delete(dbMod.users)
      .where(orm.inArray(dbMod.users.id, STAFF));
    await dbMod.db
      .delete(dbMod.contactHistoryImports)
      .where(orm.like(dbMod.contactHistoryImports.emailAddress, `%${RUN}%`));
  });

  beforeEach(() => {
    running = 0;
    maxRunning = 0;
    finished = [];
    importers.gmail.mockReset().mockImplementation(importer("gmail"));
    importers.calendar.mockReset().mockImplementation(importer("calendar"));
  });

  it("imports one source at a time for every connected account, oldest first", async () => {
    await link(` ${address("Ada")} `);
    await link(address("bo"));
    // Two wake-ups close together still run a single queue.
    await Promise.all([
      lib.drainContactHistoryImports(),
      lib.drainContactHistoryImports(),
    ]);
    expect(maxRunning).toBe(1);
    const mine = finished.filter((entry) =>
      STAFF.some((id) => entry.includes(id)),
    );
    expect(mine).toEqual(
      [address("ada"), address("bo")].flatMap((email) =>
        STAFF.flatMap((id) => [
          `${email} ${id} calendar`,
          `${email} ${id} gmail`,
        ]),
      ),
    );
    finished = [];
    await lib.drainContactHistoryImports();
    expect(finished).toEqual([]);
  });

  it("does not queue an import when the link is rolled back", async () => {
    await expect(
      dbMod.db.transaction(async (tx) => {
        await lib.enqueueContactHistoryImports(tx, address("cy"));
        throw new Error("link failed");
      }),
    ).rejects.toThrow("link failed");
    expect(await rowsFor(address("cy"))).toEqual([]);
  });

  it("leaves the accounts of archived staff alone", async () => {
    const setArchived = (archivedAt: Date | null) =>
      dbMod.db
        .update(dbMod.users)
        .set({ archivedAt })
        .where(orm.eq(dbMod.users.id, STAFF[1]!));
    try {
      await link(address("gil"));
      await setArchived(new Date());
      await link(address("hal"));
      expect(
        new Set((await rowsFor(address("hal"))).map((r) => r.mailboxUserId)),
      ).not.toContain(STAFF[1]);
      await lib.drainContactHistoryImports();
      expect(finished.some((entry) => entry.includes(STAFF[1]!))).toBe(false);
      expect(finished).toContain(`${address("gil")} ${STAFF[0]} gmail`);

      // What was queued before they were archived runs once they are restored.
      finished = [];
      await setArchived(null);
      await lib.drainContactHistoryImports();
      expect(finished).toEqual([
        `${address("gil")} ${STAFF[1]} calendar`,
        `${address("gil")} ${STAFF[1]} gmail`,
      ]);
    } finally {
      await setArchived(null);
    }
  });

  it("retries a failed import later and keeps running the others", async () => {
    importers.gmail.mockImplementation(async (userId, emailAddress) => {
      if (emailAddress === address("dee") && userId === STAFF[0]) {
        throw new Error("connection timeout");
      }
      return importer("gmail")(userId, emailAddress);
    });
    await link(address("dee"));
    await lib.drainContactHistoryImports();
    const failed = (await rowsFor(address("dee"))).filter(
      (r) => !r.completedAt,
    );
    expect(failed).toMatchObject([
      {
        mailboxUserId: STAFF[0],
        source: "gmail",
        attempts: 1,
        lastError: "connection timeout",
      },
    ]);
    expect(failed[0]!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());

    importers.gmail.mockImplementation(importer("gmail"));
    finished = [];
    await retryNow(address("dee"));
    await lib.drainContactHistoryImports();
    expect(finished).toEqual([`${address("dee")} ${STAFF[0]} gmail`]);
    expect((await rowsFor(address("dee"))).every((r) => r.completedAt)).toBe(
      true,
    );
  });

  it("picks up an import that was cut off, and stops after the last attempt", async () => {
    await link(address("eli"));
    // What a killed API leaves behind: an attempt counted but never finished.
    await dbMod.db
      .update(dbMod.contactHistoryImports)
      .set({ attempts: lib.MAX_ATTEMPTS - 1 })
      .where(orm.eq(dbMod.contactHistoryImports.emailAddress, address("eli")));
    importers.gmail.mockRejectedValue(new Error("still failing"));
    await lib.drainContactHistoryImports();
    await retryNow(address("eli"));
    finished = [];
    importers.gmail.mockClear();
    await lib.drainContactHistoryImports();
    const rows = await rowsFor(address("eli"));
    expect(
      rows.filter((r) => r.source === "calendar").every((r) => r.completedAt),
    ).toBe(true);
    expect(
      rows.filter((r) => r.source === "gmail").every((r) => !r.completedAt),
    ).toBe(true);
    expect(importers.gmail).not.toHaveBeenCalledWith(STAFF[0], address("eli"));
  });

  it("runs again when the address is linked again during an import", async () => {
    let relinked = false;
    importers.gmail.mockImplementation(async (userId, emailAddress) => {
      if (!relinked && emailAddress === address("fay")) {
        relinked = true;
        await link(address("fay"));
      }
      return importer("gmail")(userId, emailAddress);
    });
    await link(address("fay"));
    await lib.drainContactHistoryImports();
    const gmailRuns = finished.filter(
      (e) => e === `${address("fay")} ${STAFF[0]} gmail`,
    );
    expect(gmailRuns).toHaveLength(2);
    expect((await rowsFor(address("fay"))).every((r) => r.completedAt)).toBe(
      true,
    );
  });
});
