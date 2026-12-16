import { db } from "@workspace/db";
import { emailMessages, emailSyncSkip } from "@workspace/db/schema";
import { and, eq, inArray, isNotNull, isNull, lt, or } from "drizzle-orm";
import type { Request } from "express";
import pLimit from "p-limit";
import { recordAudit } from "./audit";
import { gmailIsDraft } from "./emailDeliveryState";
import {
  GmailNotFoundError,
  getMessage,
  listMessageIds,
} from "./gmail";
import { getValidGoogleAccessTokenForUser } from "./googleTokenStore";
import { logger } from "./logger";

/**
 * One-time (re-runnable) repair of stored Gmail delivery state.
 *
 * `email_messages.is_draft` only exists since migration 0290 (Dec 1, 2026).
 * Drafts synced before then were stored with is_draft = false and read as
 * sent mail; sync only re-checks a stored row when Gmail reports a label
 * change on it, so they never corrected themselves. Separately, every saved
 * version of a draft used to stay as its own row.
 *
 * For one mailbox this:
 *   1. Lists Gmail's current drafts and marks every stored copy of them as a
 *      draft (messages and header-only skip rows).
 *   2. Lists Gmail's Sent mail sent before the repair cutoff. A stored
 *      "sent" row from before the cutoff that is neither in Sent nor a current
 *      draft gets its labels re-read: DRAFT without SENT becomes a draft; a
 *      404 is left unchanged and only counted (it may be deleted sent mail).
 *   3. Re-reads stored drafts that are no longer current drafts: a 404 is a
 *      superseded or discarded version and is retired (gmail_removed_at); one
 *      that now carries SENT was sent and is marked not-draft.
 *
 * Nothing is deleted; dates, content, matches and tasks are untouched. Every
 * changed row id is written to the audit log so a change can be reversed.
 * `dryRun` performs the same reads and reports the same counts but writes
 * nothing. Label re-reads are capped per run (`maxLabelChecks`); `remaining`
 * says how many are left for the next run.
 */

/** Rows synced on or after this date already carry Gmail's DRAFT flag. */
export const DRAFT_FLAG_CUTOFF = new Date("2026-12-02T00:00:00Z");
const GMAIL_CUTOFF_QUERY = "before:2026/12/03";
const LIST_PAGE_SIZE = 500;
const MAX_LIST_PAGES = 400;
const DEFAULT_MAX_LABEL_CHECKS = 400;
const LABEL_CHECK_CONCURRENCY = 4;
const AUDIT_ID_LIMIT = 5000;

export interface DraftRecheckReport {
  mailboxUserId: string;
  dryRun: boolean;
  notConnected: boolean;
  currentDrafts: number;
  /** Stored messages marked as drafts because they are current Gmail drafts. */
  messagesMarkedDraft: number;
  /** Header-only skip rows marked as drafts because they are current drafts. */
  skipRowsMarkedDraft: number;
  /** Older "sent" rows whose Gmail labels show an unsent draft. */
  labelChecksMarkedDraft: number;
  /** Stored drafts Gmail has deleted (superseded or discarded versions). */
  draftsRetired: number;
  /** Stored drafts that Gmail now shows as sent. */
  draftsMarkedSent: number;
  /** Older "sent" rows Gmail no longer has (404). Left unchanged. */
  goneLeftUnchanged: number;
  labelChecks: number;
  remaining: number;
  errors: number;
}

async function listAllIds(accessToken: string, q: string): Promise<Set<string>> {
  const out = new Set<string>();
  let pageToken: string | null = null;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const res = await listMessageIds(accessToken, {
      q,
      pageToken,
      maxResults: LIST_PAGE_SIZE,
    });
    for (const m of res.messages) out.add(m.id);
    if (!res.nextPageToken) return out;
    pageToken = res.nextPageToken;
  }
  throw new Error(`Gmail listing for "${q}" exceeded ${MAX_LIST_PAGES} pages`);
}

type LabelResult = { id: string; labels: string[] | null; error?: true };

async function readLabels(accessToken: string, ids: string[]): Promise<LabelResult[]> {
  const limit = pLimit(LABEL_CHECK_CONCURRENCY);
  return Promise.all(
    ids.map((id) =>
      limit(async (): Promise<LabelResult> => {
        try {
          const m = await getMessage(accessToken, id, "metadata");
          return { id, labels: m.labelIds ?? [] };
        } catch (e) {
          if (e instanceof GmailNotFoundError) return { id, labels: null };
          logger.warn({ err: e, gmailId: id }, "Draft re-check: label read failed");
          return { id, labels: null, error: true };
        }
      }),
    ),
  );
}

export async function recheckMailboxDraftState(args: {
  mailboxUserId: string;
  dryRun: boolean;
  req: Request;
  maxLabelChecks?: number;
}): Promise<DraftRecheckReport> {
  const { mailboxUserId, dryRun } = args;
  const maxLabelChecks = args.maxLabelChecks ?? DEFAULT_MAX_LABEL_CHECKS;
  const report: DraftRecheckReport = {
    mailboxUserId,
    dryRun,
    notConnected: false,
    currentDrafts: 0,
    messagesMarkedDraft: 0,
    skipRowsMarkedDraft: 0,
    labelChecksMarkedDraft: 0,
    draftsRetired: 0,
    draftsMarkedSent: 0,
    goneLeftUnchanged: 0,
    labelChecks: 0,
    remaining: 0,
    errors: 0,
  };
  const grant = await getValidGoogleAccessTokenForUser(mailboxUserId);
  if (!grant) {
    report.notConnected = true;
    return report;
  }

  const draftIds = await listAllIds(grant.accessToken, "in:drafts");
  report.currentDrafts = draftIds.size;
  const sentIds = await listAllIds(grant.accessToken, `in:sent ${GMAIL_CUTOFF_QUERY}`);
  const draftIdList = [...draftIds];

  // 1. Current drafts stored as anything other than a live draft.
  const toMarkDraft = draftIdList.length
    ? await db
        .select({ id: emailMessages.id })
        .from(emailMessages)
        .where(
          and(
            eq(emailMessages.mailboxUserId, mailboxUserId),
            inArray(emailMessages.gmailMessageId, draftIdList),
            or(eq(emailMessages.isDraft, false), isNotNull(emailMessages.gmailRemovedAt)),
          ),
        )
    : [];
  const skipToMarkDraft = draftIdList.length
    ? await db
        .select({ gmailMessageId: emailSyncSkip.gmailMessageId })
        .from(emailSyncSkip)
        .where(
          and(
            eq(emailSyncSkip.mailboxUserId, mailboxUserId),
            inArray(emailSyncSkip.gmailMessageId, draftIdList),
            eq(emailSyncSkip.isDraft, false),
          ),
        )
    : [];

  // 2. Older "sent" rows that Gmail does not list as Sent.
  const olderSent = await db
    .select({ id: emailMessages.id, gmailMessageId: emailMessages.gmailMessageId })
    .from(emailMessages)
    .where(
      and(
        eq(emailMessages.mailboxUserId, mailboxUserId),
        eq(emailMessages.direction, "sent"),
        eq(emailMessages.isDraft, false),
        lt(emailMessages.sentAt, DRAFT_FLAG_CUTOFF),
      ),
    );
  const suspectSent = olderSent.filter(
    (r) => !sentIds.has(r.gmailMessageId) && !draftIds.has(r.gmailMessageId),
  );

  // 3. Stored live drafts that are no longer current Gmail drafts.
  const storedDrafts = await db
    .select({ id: emailMessages.id, gmailMessageId: emailMessages.gmailMessageId })
    .from(emailMessages)
    .where(
      and(
        eq(emailMessages.mailboxUserId, mailboxUserId),
        eq(emailMessages.isDraft, true),
        isNull(emailMessages.gmailRemovedAt),
      ),
    );
  const staleDrafts = storedDrafts.filter((r) => !draftIds.has(r.gmailMessageId));

  // Label re-reads, capped per run. Stale drafts first: they are the visible
  // clutter, and their count is bounded by how much drafting happened.
  const queue = [
    ...staleDrafts.map((r) => ({ ...r, kind: "stale_draft" as const })),
    ...suspectSent.map((r) => ({ ...r, kind: "suspect_sent" as const })),
  ];
  const batch = queue.slice(0, maxLabelChecks);
  report.remaining = queue.length - batch.length;
  report.labelChecks = batch.length;
  const labels = new Map(
    (await readLabels(grant.accessToken, batch.map((r) => r.gmailMessageId))).map((r) => [r.id, r]),
  );

  const markDraftIds = toMarkDraft.map((r) => r.id);
  const retireIds: string[] = [];
  const markSentIds: string[] = [];
  for (const row of batch) {
    const result = labels.get(row.gmailMessageId);
    if (!result || result.error) {
      report.errors++;
      continue;
    }
    if (row.kind === "stale_draft") {
      if (result.labels === null) retireIds.push(row.id);
      else if (result.labels.includes("SENT") && !gmailIsDraft(result.labels)) markSentIds.push(row.id);
    } else if (result.labels === null) {
      report.goneLeftUnchanged++;
    } else if (gmailIsDraft(result.labels) && !result.labels.includes("SENT")) {
      markDraftIds.push(row.id);
      report.labelChecksMarkedDraft++;
    }
  }
  report.messagesMarkedDraft = toMarkDraft.length;
  report.skipRowsMarkedDraft = skipToMarkDraft.length;
  report.draftsRetired = retireIds.length;
  report.draftsMarkedSent = markSentIds.length;

  const changed =
    markDraftIds.length + skipToMarkDraft.length + retireIds.length + markSentIds.length;
  if (dryRun || changed === 0) return report;

  const now = new Date();
  const skipIds = skipToMarkDraft.map((r) => r.gmailMessageId);
  await db.transaction(async (tx) => {
    if (markDraftIds.length) {
      await tx
        .update(emailMessages)
        .set({ isDraft: true, gmailRemovedAt: null, updatedAt: now })
        .where(and(eq(emailMessages.mailboxUserId, mailboxUserId), inArray(emailMessages.id, markDraftIds)));
    }
    if (skipIds.length) {
      await tx
        .update(emailSyncSkip)
        .set({ isDraft: true })
        .where(
          and(
            eq(emailSyncSkip.mailboxUserId, mailboxUserId),
            inArray(emailSyncSkip.gmailMessageId, skipIds),
          ),
        );
    }
    if (retireIds.length) {
      await tx
        .update(emailMessages)
        .set({ gmailRemovedAt: now, updatedAt: now })
        .where(
          and(
            eq(emailMessages.mailboxUserId, mailboxUserId),
            inArray(emailMessages.id, retireIds),
            eq(emailMessages.isDraft, true),
          ),
        );
    }
    if (markSentIds.length) {
      await tx
        .update(emailMessages)
        .set({ isDraft: false, updatedAt: now })
        .where(and(eq(emailMessages.mailboxUserId, mailboxUserId), inArray(emailMessages.id, markSentIds)));
    }
    await recordAudit(tx, args.req, {
      action: "update",
      entityType: "email_draft_recheck",
      entityId: mailboxUserId,
      summary:
        `Gmail draft re-check: ${markDraftIds.length} messages and ${skipIds.length} skipped headers marked as drafts, ` +
        `${retireIds.length} removed drafts hidden, ${markSentIds.length} drafts marked sent`,
      metadata: {
        // To undo: is_draft=false for markedDraft, gmail_removed_at=null for
        // retired, is_draft=true for markedSent, skip is_draft=false.
        markedDraftMessageIds: markDraftIds.slice(0, AUDIT_ID_LIMIT),
        markedDraftSkipGmailIds: skipIds.slice(0, AUDIT_ID_LIMIT),
        retiredDraftMessageIds: retireIds.slice(0, AUDIT_ID_LIMIT),
        markedSentMessageIds: markSentIds.slice(0, AUDIT_ID_LIMIT),
        truncated:
          Math.max(markDraftIds.length, skipIds.length, retireIds.length, markSentIds.length) > AUDIT_ID_LIMIT,
        report: { ...report },
      },
    });
  });
  return report;
}
