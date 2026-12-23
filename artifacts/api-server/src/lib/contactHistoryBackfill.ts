import { db } from "@workspace/db";
import { googleOauthTokens } from "@workspace/db/schema";
import { isNull } from "drizzle-orm";
import { backfillEmailAddressForUser } from "./gmailBackfill";
import { backfillCalendarAddressForUser } from "./calendarSync";
import { logger } from "./logger";

interface ContactHistoryBackfillArgs {
  personId: string;
  emailAddress: string;
}

/** Addresses waiting for or running an import, so a repeat link is a no-op. */
const pending = new Set<string>();

/** Settles when the last queued import has finished. Never rejects. */
let tail: Promise<void> = Promise.resolve();

/**
 * Backfill every connected staff mailbox and primary calendar after a contact
 * address is linked. The API response does not wait for Google history, while
 * the retained CRM rows were already attributed transactionally by the route.
 *
 * Imports run one at a time in this process, in the order they were queued.
 * Both sources wait for the mailbox's sync lock on a pooled connection they
 * hold throughout, so overlapping imports each park two connections behind the
 * same lock. A handful of addresses linked close together was enough to exhaust
 * the pool and fail unrelated requests.
 * The queue is in memory: an API restart drops whatever has not finished.
 */
export function queueContactHistoryBackfill(
  args: ContactHistoryBackfillArgs,
): void {
  const emailAddress = args.emailAddress.trim().toLowerCase();
  const key = `${args.personId}:${emailAddress}`;
  if (!emailAddress || pending.has(key)) return;
  pending.add(key);
  tail = tail.then(async () => {
    try {
      await runContactHistoryBackfill({
        personId: args.personId,
        emailAddress,
      });
    } catch (err) {
      logger.error(
        { err, personId: args.personId, emailAddress },
        "Contact history backfill failed",
      );
    } finally {
      pending.delete(key);
    }
  });
}

async function runContactHistoryBackfill({
  personId,
  emailAddress,
}: ContactHistoryBackfillArgs): Promise<void> {
  const connectedUsers = await db
    .select({ userId: googleOauthTokens.userId })
    .from(googleOauthTokens)
    .where(isNull(googleOauthTokens.revokedAt));
  const sources = [
    ["gmail", backfillEmailAddressForUser],
    ["calendar", backfillCalendarAddressForUser],
  ] as const;
  for (const { userId } of connectedUsers) {
    // One source at a time, and a failure in one mailbox or calendar must not
    // cost the contact the history held in the others.
    for (const [source, backfill] of sources) {
      try {
        const outcome = await backfill(userId, emailAddress);
        logger.info(
          { personId, emailAddress, userId, source, outcome },
          "Contact history backfill completed for connected Google account",
        );
      } catch (err) {
        logger.error(
          { err, personId, emailAddress, userId, source },
          "Contact history backfill failed for connected Google account",
        );
      }
    }
  }
}
