import { db, pool } from "@workspace/db";
import {
  contactHistoryImports,
  googleOauthTokens,
  users,
} from "@workspace/db/schema";
import { and, asc, eq, getTableColumns, isNull, lt, lte, sql } from "drizzle-orm";
import { backfillEmailAddressForUser } from "./gmailBackfill";
import { backfillCalendarAddressForUser } from "./calendarSync";
import { scheduleBackgroundJob } from "./backgroundJobs";
import { logger } from "./logger";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const CHECK_INTERVAL_MS = 60_000;
/** Stops retrying an import that keeps failing or keeps dying with the API. */
export const MAX_ATTEMPTS = 8;
const RETRY_DELAY_MINUTES = 10;

/** Global advisory lock: one import at a time across every API instance. */
const LOCK_KEY1 = 9_005;
const LOCK_KEY2 = 1;

let scheduled = false;
let draining = false;

/**
 * Put a newly linked contact address on the import work list, for the Gmail
 * and Calendar history of every connected account of active staff, the same
 * accounts the sync scheduler reads. Call it in the
 * transaction that links the address, then `wakeContactHistoryImports` once
 * that commits. The list is stored because the API can be restarted, or its
 * instance replaced, at any moment while imports take minutes each.
 */
export async function enqueueContactHistoryImports(
  tx: Tx,
  rawEmailAddress: string,
): Promise<void> {
  const emailAddress = rawEmailAddress.trim().toLowerCase();
  if (!emailAddress) return;
  const connectedUsers = await tx
    .select({ userId: googleOauthTokens.userId })
    .from(googleOauthTokens)
    .innerJoin(users, eq(users.id, googleOauthTokens.userId))
    .where(and(isNull(googleOauthTokens.revokedAt), isNull(users.archivedAt)));
  if (connectedUsers.length === 0) return;
  await tx
    .insert(contactHistoryImports)
    .values(
      connectedUsers.flatMap(({ userId }) =>
        (["gmail", "calendar"] as const).map((source) => ({
          emailAddress,
          mailboxUserId: userId,
          source,
        })),
      ),
    )
    .onConflictDoUpdate({
      target: [
        contactHistoryImports.emailAddress,
        contactHistoryImports.mailboxUserId,
        contactHistoryImports.source,
      ],
      set: {
        requestedAt: sql`now()`,
        attempts: 0,
        nextAttemptAt: sql`now()`,
        completedAt: null,
        lastError: null,
      },
    });
}

/** Start working the list now instead of at the next minute's check. */
export function wakeContactHistoryImports(): void {
  // Without the scheduler (tests, or syncing switched off) nothing drains.
  if (!scheduled) return;
  void drainContactHistoryImports().catch((err) =>
    logger.error({ err }, "Contact history imports failed"),
  );
}

/**
 * Run every due import, oldest first and one at a time. Each one holds a
 * pooled connection for its mailbox lock on top of those its queries use, so
 * overlapping imports exhaust the pool and fail unrelated requests. Returns
 * null when a drain is already running here or in another API instance.
 */
export async function drainContactHistoryImports(): Promise<number | null> {
  if (draining) return null;
  draining = true;
  try {
    const client = await pool.connect();
    try {
      const got = await client.query<{ acquired: boolean }>(
        "SELECT pg_try_advisory_lock($1::int4, $2::int4) AS acquired",
        [LOCK_KEY1, LOCK_KEY2],
      );
      if (got.rows[0]?.acquired !== true) return null;
      try {
        let ran = 0;
        while (await runNextImport()) ran++;
        return ran;
      } finally {
        await client
          .query("SELECT pg_advisory_unlock($1::int4, $2::int4)", [
            LOCK_KEY1,
            LOCK_KEY2,
          ])
          .catch((err: unknown) =>
            logger.warn({ err }, "Contact history import unlock failed"),
          );
      }
    } finally {
      client.release();
    }
  } finally {
    draining = false;
  }
}

/**
 * Runs the oldest due import. Returns false when there is none. Imports queued
 * for someone archived since then wait, and run if that person is restored.
 */
async function runNextImport(): Promise<boolean> {
  const [due] = await db
    .select(getTableColumns(contactHistoryImports))
    .from(contactHistoryImports)
    .innerJoin(users, eq(users.id, contactHistoryImports.mailboxUserId))
    .where(
      and(
        isNull(users.archivedAt),
        isNull(contactHistoryImports.completedAt),
        lt(contactHistoryImports.attempts, MAX_ATTEMPTS),
        lte(contactHistoryImports.nextAttemptAt, sql`now()`),
      ),
    )
    .orderBy(
      asc(contactHistoryImports.requestedAt),
      asc(contactHistoryImports.emailAddress),
      asc(contactHistoryImports.mailboxUserId),
      asc(contactHistoryImports.source),
    )
    .limit(1);
  if (!due) return false;

  const { emailAddress, mailboxUserId, source } = due;
  // Linking the address again mid-run resets the row with a newer request
  // time; matching on the attempt keeps this run from closing that request.
  const attempt = due.attempts + 1;
  const thisRow = and(
    eq(contactHistoryImports.emailAddress, emailAddress),
    eq(contactHistoryImports.mailboxUserId, mailboxUserId),
    eq(contactHistoryImports.source, source),
  );
  await db
    .update(contactHistoryImports)
    .set({
      attempts: attempt,
      nextAttemptAt: sql`now() + make_interval(mins => ${RETRY_DELAY_MINUTES * attempt})`,
    })
    .where(thisRow);
  const thisAttempt = and(thisRow, eq(contactHistoryImports.attempts, attempt));

  let error: string | null = null;
  try {
    const backfill =
      source === "gmail"
        ? backfillEmailAddressForUser
        : backfillCalendarAddressForUser;
    const outcome = await backfill(mailboxUserId, emailAddress);
    // An account disconnected since then has nothing left to import.
    if (!outcome.ok && !outcome.notConnected) {
      error = `${outcome.errors} item(s) could not be imported`;
    }
    logger.info(
      { emailAddress, userId: mailboxUserId, source, attempt, outcome },
      "Contact history import finished",
    );
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    logger.error(
      { err, emailAddress, userId: mailboxUserId, source, attempt },
      "Contact history import failed",
    );
  }
  await db
    .update(contactHistoryImports)
    .set(
      error === null
        ? { completedAt: sql`now()`, lastError: null }
        : { lastError: error.slice(0, 500) },
    )
    .where(thisAttempt);
  return true;
}

export function startContactHistoryImportScheduler(): void {
  if (process.env["NODE_ENV"] === "test") return;
  if (process.env["DISABLE_SYNC_SCHEDULER"] === "1") return;
  scheduled = true;
  scheduleBackgroundJob({
    name: "contact_history_imports",
    everyMs: CHECK_INTERVAL_MS,
    run: drainContactHistoryImports,
  });
}
