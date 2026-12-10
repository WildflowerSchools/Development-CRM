import { db } from "@workspace/db";
import { emailSyncSkip, emails } from "@workspace/db/schema";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import { extractMessageParts, getHeader, getMessage, parseAddressHeader } from "./gmail";
import { getValidGoogleAccessTokenForUser } from "./googleTokenStore";
import { logger } from "./logger";
import { processUnmatchedContactCandidate } from "./contactCandidatePipeline";

const RECENT_DAYS = 30;
const MAX_SKIPPED_MESSAGES = 2_000;

export type ContactCandidateScanReport = {
  scanned: number;
  queued: number;
  skipped: number;
  errors: number;
};

let scanInProgress = false;

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Replays only recent unmatched received mail through the same candidate
 * pipeline. It deliberately keeps skipped mail in its existing retention
 * boundary: full email content is fetched transiently and is retained only if
 * the shared candidate pipeline creates or refreshes a reviewable proposal.
 */
export async function scanRecentContactCandidates(
  now = new Date(),
): Promise<ContactCandidateScanReport> {
  const report: ContactCandidateScanReport = {
    scanned: 0,
    queued: 0,
    skipped: 0,
    errors: 0,
  };
  const since = new Date(now.getTime() - RECENT_DAYS * 24 * 60 * 60 * 1000);
  const rows = await db
    .select({
      mailboxUserId: emailSyncSkip.mailboxUserId,
      gmailMessageId: emailSyncSkip.gmailMessageId,
      fromAddrs: emailSyncSkip.fromAddrs,
      subject: emailSyncSkip.subject,
      sentAt: emailSyncSkip.sentAt,
    })
    .from(emailSyncSkip)
    .where(gte(emailSyncSkip.sentAt, since))
    .orderBy(desc(emailSyncSkip.sentAt))
    .limit(MAX_SKIPPED_MESSAGES);

  const grants = new Map<string, Awaited<ReturnType<typeof getValidGoogleAccessTokenForUser>>>();
  for (const row of rows) {
    report.scanned++;
    const senderEmail = row.fromAddrs[0] ? normalizeEmail(row.fromAddrs[0]) : null;
    if (!senderEmail || !row.sentAt) {
      report.skipped++;
      continue;
    }
    try {
      const [known] = await db
        .select({ email: emails.email })
        .from(emails)
        .where(eq(sql<string>`lower(trim(${emails.email}))`, senderEmail))
        .limit(1);
      if (known) {
        report.skipped++;
        continue;
      }
      if (!grants.has(row.mailboxUserId)) {
        grants.set(
          row.mailboxUserId,
          await getValidGoogleAccessTokenForUser(row.mailboxUserId),
        );
      }
      const grant = grants.get(row.mailboxUserId);
      if (!grant || senderEmail === normalizeEmail(grant.googleEmail)) {
        report.skipped++;
        continue;
      }
      const metadata = await getMessage(grant.accessToken, row.gmailMessageId, "metadata");
      const from = parseAddressHeader(getHeader(metadata.payload, "From"))[0];
      if (!from || normalizeEmail(from) !== senderEmail) {
        report.skipped++;
        continue;
      }
      await processUnmatchedContactCandidate({
        mailboxUserId: row.mailboxUserId,
        gmailMessageId: row.gmailMessageId,
        senderEmail,
        senderName: getHeader(metadata.payload, "From")
          ?.replace(/<[^>]+>/, "")
          .replace(/^["'\s]+|["'\s]+$/g, "")
          .trim() || null,
        subject: getHeader(metadata.payload, "Subject") ?? row.subject,
        sentAt: row.sentAt,
        headers: {
          "List-Unsubscribe": getHeader(metadata.payload, "List-Unsubscribe") ?? null,
          "List-Id": getHeader(metadata.payload, "List-Id") ?? null,
          Precedence: getHeader(metadata.payload, "Precedence") ?? null,
          "Auto-Submitted": getHeader(metadata.payload, "Auto-Submitted") ?? null,
        },
        fetchContent: async () => {
          const full = await getMessage(grant.accessToken, row.gmailMessageId, "full");
          const parts = extractMessageParts(full.payload);
          return { bodyText: parts.bodyText, bodyHtml: parts.bodyHtml };
        },
      });
      report.queued++;
    } catch (error) {
      report.errors++;
      logger.warn(
        { err: error, mailboxUserId: row.mailboxUserId, gmailMessageId: row.gmailMessageId },
        "Recent contact candidate scan skipped a message",
      );
    }
  }
  return report;
}

/**
 * One process-wide fire-and-forget scan. Repeating the admin action while one
 * is already active is a harmless no-op; proposal/evidence upserts make
 * completed scans safe to repeat.
 */
export function startRecentContactCandidateScan(
  run: () => Promise<ContactCandidateScanReport> = scanRecentContactCandidates,
): boolean {
  if (scanInProgress) return false;
  scanInProgress = true;
  void run()
    .then((report) => {
      logger.info({ ...report, days: RECENT_DAYS }, "Recent contact candidate scan completed");
    })
    .catch((error) => {
      logger.warn({ err: error }, "Recent contact candidate scan failed");
    })
    .finally(() => {
      scanInProgress = false;
    });
  return true;
}

export const CONTACT_CANDIDATE_SCAN_DAYS = RECENT_DAYS;
