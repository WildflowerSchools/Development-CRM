import { db } from "@workspace/db";
import {
  calendarSyncState,
  donorboxSyncState,
  emailSyncState,
  flodeskSyncState,
  googleOauthTokens,
  mediaIngestState,
  schoolSyncState,
  stripeSyncState,
  syncAlerts,
  tasks,
  users,
} from "@workspace/db/schema";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  isBackgroundJobRegistered,
  scheduleBackgroundJob,
} from "./backgroundJobs";
import { newId } from "./helpers";
import { logger } from "./logger";
import { getActiveQuickbooksConnectionRow } from "./quickbooksTokenStore";
import { withSyncLock } from "./syncLock";

/**
 * Tells the team's Slack channel, and the app's owner in it, when a sync has not worked for a day, and again every
 * week until it does. See docs/background-jobs.md.
 */
const OWNER_EMAIL = "matthew.kramer@wildflowerschools.org";
const OWNER_SLACK_ID = "U1BCTHLQ7";
/** An incoming webhook, which can only post to the one channel it was made for. */
const WEBHOOK_ENV = "SLACK_SYNC_ALERT_WEBHOOK_URL";
const APP_URL = "https://wfcrm.replit.app";

const HOUR_MS = 60 * 60_000;
const CHECK_INTERVAL_MS = HOUR_MS;
const REMIND_AFTER_MS = 7 * 24 * HOUR_MS;
const ALERT_AFTER_MS = 24 * HOUR_MS;
/** Nightly syncs start at any time in a window of up to three hours. */
const NIGHTLY_ALERT_AFTER_MS = 28 * HOUR_MS;

export interface SyncHealth {
  key: string;
  name: string;
  /** When it last finished a run, or was connected if that is later. */
  lastRunAt: Date;
  error: string | null;
  /** Mid-run, with the last run's result already cleared. */
  running?: boolean;
  alertAfterMs: number;
}

interface FailingSync {
  sync: SyncHealth;
  failingSince: Date;
}

const latest = (...dates: (Date | null)[]): Date =>
  new Date(Math.max(...dates.map((date) => date?.getTime() ?? 0)));

/** Every sync that is switched on, from its own state row. */
export async function readSyncHealth(): Promise<SyncHealth[]> {
  const health: SyncHealth[] = [];

  if (isBackgroundJobRegistered("quickbooks_sync")) {
    const row = await getActiveQuickbooksConnectionRow();
    if (row) {
      health.push({
        key: "quickbooks",
        name: "QuickBooks",
        // Only a successful run moves lastSyncedAt.
        lastRunAt: latest(row.lastSyncedAt, row.grantedAt),
        error: row.lastError,
        alertAfterMs: ALERT_AFTER_MS,
      });
    }
  }

  if (isBackgroundJobRegistered("stripe_sync")) {
    const [row] = await db
      .select()
      .from(stripeSyncState)
      .orderBy(sql`${stripeSyncState.lastRunAt} DESC NULLS LAST`)
      .limit(1);
    if (row) {
      health.push({
        key: "stripe",
        name: "Stripe",
        lastRunAt: row.lastRunAt ?? row.createdAt,
        error: row.lastError,
        alertAfterMs: ALERT_AFTER_MS,
      });
    }
  }

  // These four share one shape of run-state row.
  for (const { job, key, name, table, alertAfterMs } of [
    {
      job: "donorbox_sync",
      key: "donorbox",
      name: "Donorbox",
      table: donorboxSyncState,
      alertAfterMs: ALERT_AFTER_MS,
    },
    {
      job: "school_sync",
      key: "schools",
      name: "Schools (Airtable)",
      table: schoolSyncState,
      alertAfterMs: NIGHTLY_ALERT_AFTER_MS,
    },
    {
      job: "flodesk_sync",
      key: "flodesk",
      name: "Flodesk",
      table: flodeskSyncState,
      alertAfterMs: NIGHTLY_ALERT_AFTER_MS,
    },
    {
      job: "media_ingest",
      key: "media",
      name: "Media mentions",
      table: mediaIngestState,
      alertAfterMs: NIGHTLY_ALERT_AFTER_MS,
    },
  ]) {
    if (!isBackgroundJobRegistered(job)) continue;
    const [row] = await db
      .select({
        lastRunFinishedAt: table.lastRunFinishedAt,
        lastStatus: table.lastStatus,
        lastError: table.lastError,
        createdAt: table.createdAt,
      })
      .from(table)
      .limit(1);
    if (!row) continue;
    health.push({
      key,
      name,
      lastRunAt: row.lastRunFinishedAt ?? row.createdAt,
      error: row.lastError,
      running: row.lastStatus === "running",
      alertAfterMs,
    });
  }

  if (isBackgroundJobRegistered("google_sync")) {
    const accounts = await db
      .select({
        userId: users.id,
        email: users.email,
        grantedAt: googleOauthTokens.grantedAt,
        tokenError: googleOauthTokens.lastError,
        gmailSyncedAt: emailSyncState.lastSyncedAt,
        gmailError: emailSyncState.lastError,
        calendarSyncedAt: calendarSyncState.lastSyncedAt,
        calendarError: calendarSyncState.lastError,
      })
      .from(googleOauthTokens)
      .innerJoin(users, eq(users.id, googleOauthTokens.userId))
      .leftJoin(emailSyncState, eq(emailSyncState.mailboxUserId, users.id))
      .leftJoin(
        calendarSyncState,
        eq(calendarSyncState.calendarUserId, users.id),
      )
      // The accounts the sync scheduler reads.
      .where(and(isNull(googleOauthTokens.revokedAt), isNull(users.archivedAt)))
      .orderBy(users.email);
    for (const account of accounts) {
      health.push(
        {
          key: `gmail:${account.userId}`,
          name: `Gmail for ${account.email}`,
          lastRunAt: latest(account.gmailSyncedAt, account.grantedAt),
          error: account.tokenError ?? account.gmailError,
          alertAfterMs: ALERT_AFTER_MS,
        },
        {
          key: `calendar:${account.userId}`,
          name: `Google Calendar for ${account.email}`,
          lastRunAt: latest(account.calendarSyncedAt, account.grantedAt),
          error: account.tokenError ?? account.calendarError,
          alertAfterMs: ALERT_AFTER_MS,
        },
      );
    }
  }

  return health;
}

/** Record who is failing since when, and return the ones to tell about now. */
async function findSyncsToReport(now: Date): Promise<FailingSync[]> {
  const known = new Map(
    (await db.select().from(syncAlerts)).map((row) => [row.syncKey, row]),
  );
  const report: FailingSync[] = [];
  for (const sync of await readSyncHealth()) {
    const row = known.get(sync.key);
    const overdue =
      now.getTime() - sync.lastRunAt.getTime() >= sync.alertAfterMs;
    if (!overdue && !sync.error) {
      if (sync.running || !row?.failingSince) continue;
      await db
        .update(syncAlerts)
        .set({ failingSince: null, alertedAt: null })
        .where(eq(syncAlerts.syncKey, sync.key));
      continue;
    }

    // A run that only fails still counts as a run, so the first failure seen is
    // the start. One that stopped running has been out since its last run.
    let failingSince = row?.failingSince ?? now;
    if (overdue && sync.lastRunAt < failingSince) failingSince = sync.lastRunAt;
    if (failingSince.getTime() !== row?.failingSince?.getTime()) {
      await db
        .insert(syncAlerts)
        .values({ syncKey: sync.key, failingSince })
        .onConflictDoUpdate({
          target: syncAlerts.syncKey,
          set: { failingSince },
        });
    }

    const longEnough =
      now.getTime() - failingSince.getTime() >= sync.alertAfterMs;
    const toldLately =
      !!row?.alertedAt &&
      now.getTime() - row.alertedAt.getTime() < REMIND_AFTER_MS;
    if (longEnough && !toldLately) report.push({ sync, failingSince });
  }
  return report;
}

const centralTime = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});

/** Error text can quote record data, so it stays in the app. */
function describe({ sync, failingSince }: FailingSync): string {
  const signIn = /invalid_grant|token|unauthori[sz]ed|\b401\b/i;
  const reason = !sync.error
    ? "It stopped running and left no error."
    : signIn.test(sync.error)
      ? "Its sign-in looks rejected, so it probably needs reconnecting."
      : "Its runs end in an error.";
  return `${sync.name} has not synced properly since ${centralTime.format(failingSince)}. ${reason}`;
}

const WHERE_TO_LOOK =
  `See the error or reconnect at ${APP_URL}/admin?tab=integrations. ` +
  `Gmail and Calendar are reconnected by that person at ${APP_URL}/settings.`;

const escapeSlack = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Errors never carry the webhook address, which is a secret. */
async function postToSlack(text: string): Promise<void> {
  const url = process.env[WEBHOOK_ENV]?.trim();
  if (!url) throw new Error(`${WEBHOOK_ENV} is not set`);
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  if (!response) throw new Error("Slack could not be reached");
  if (!response.ok) throw new Error(`Slack answered ${response.status}`);
}

async function leaveOwnerTask(
  title: string,
  description: string,
): Promise<void> {
  const [owner] = await db
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        sql`lower(${users.email}) = ${OWNER_EMAIL}`,
        isNull(users.archivedAt),
      ),
    );
  if (!owner)
    throw new Error("Sync alert: the owner has no active CRM account");
  await db.insert(tasks).values({
    id: newId(),
    title,
    description,
    assigneeUserId: owner.id,
    createdByUserId: owner.id,
  });
}

/** Throws when neither the message nor the task could be created. */
async function tellOwner(failing: FailingSync[]): Promise<void> {
  const title =
    failing.length === 1
      ? `CRM sync not working: ${failing[0]!.sync.name}`
      : `CRM syncs not working: ${failing.length}`;
  const lines = [
    ...failing.map(describe),
    WHERE_TO_LOOK,
    "This repeats every week until it works again.",
  ];
  try {
    await postToSlack(
      [
        `<@${OWNER_SLACK_ID}> *${escapeSlack(title)}*`,
        ...lines.map(escapeSlack),
      ].join("\n"),
    );
  } catch (err) {
    logger.warn(
      { err },
      "Sync alert could not be posted to Slack; leaving a CRM task instead",
    );
    await leaveOwnerTask(title, lines.join("\n\n"));
  }
}

export async function checkSyncAlerts(now: Date = new Date()): Promise<void> {
  // One server instance at a time, so nobody is told twice.
  await withSyncLock("all", "sync_alerts", async () => {
    const failing = await findSyncsToReport(now);
    if (failing.length === 0) return;
    await tellOwner(failing);
    for (const { sync } of failing) {
      await db
        .update(syncAlerts)
        .set({ alertedAt: now })
        .where(eq(syncAlerts.syncKey, sync.key));
    }
    logger.info(
      { syncs: failing.map(({ sync }) => sync.key) },
      "Sync alert sent",
    );
  });
}

export function startSyncAlertScheduler(): void {
  // The dev database has its own connections, often left broken.
  if (process.env["NODE_ENV"] !== "production") return;
  if (process.env["DISABLE_SYNC_SCHEDULER"] === "1") return;
  scheduleBackgroundJob({
    name: "sync_alerts",
    everyMs: CHECK_INTERVAL_MS,
    run: () => checkSyncAlerts(),
  });
}
