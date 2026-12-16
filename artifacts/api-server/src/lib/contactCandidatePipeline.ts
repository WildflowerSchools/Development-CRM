import { db } from "@workspace/db";
import {
  calendarEvents,
  emailContactCandidateSuppressions,
  emailMessages,
  emailProposals,
  emailSyncSkip,
  organizations,
} from "@workspace/db/schema";
import { and, eq, isNull, sql } from "drizzle-orm";
import pLimit from "p-limit";
import { parseEmailSignature } from "./intelDetectors";
import { logger } from "./logger";
import { newId } from "./helpers";
import { prefilterContactCandidate } from "./contactCandidatePrefilter";
import {
  scoreContactCandidate,
  tryConsumeScoringBudget,
  type ContactCandidateScore,
} from "./contactCandidateScoring";
import { loadInternalDomains } from "./emailMatcher";

const RESCORE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const CANDIDATE_WORK_CONCURRENCY = 1;
const candidateWork = pLimit(CANDIDATE_WORK_CONCURRENCY);

type CandidateSource = {
  mailboxUserId: string;
  gmailMessageId: string;
  subject: string | null;
  sentAt: string;
  excerpt: string | null;
  signatureBlock: string | null;
};

type PendingCandidate = {
  id: string;
  updatedAt: Date;
  payload: Record<string, unknown>;
};

export type CandidateContent = {
  bodyText: string | null;
  bodyHtml: string | null;
};

export type UnmatchedContactCandidateInput = {
  mailboxUserId: string;
  gmailMessageId: string;
  senderEmail: string;
  senderName: string | null;
  subject: string | null;
  sentAt: Date;
  headers: Readonly<Record<string, string | null | undefined>>;
  fetchContent: () => Promise<CandidateContent>;
};

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

function emailDomain(address: string): string | null {
  const at = address.lastIndexOf("@");
  const domain = at >= 0 ? address.slice(at + 1).trim().toLowerCase() : "";
  return domain || null;
}

function cappedExcerpt(bodyText: string | null, bodyHtml: string | null): string | null {
  const raw = bodyText ?? bodyHtml?.replace(/<[^>]+>/g, " ") ?? "";
  const normalized = raw.replace(/\s+/g, " ").trim();
  return normalized ? normalized.slice(0, 2_000) : null;
}

function signatureBlock(bodyText: string | null, bodyHtml: string | null): string | null {
  // Reuse the established signature detector before retaining any tail text.
  // The text is evidence only, capped to the same narrow scope as the score.
  if (!parseEmailSignature(bodyText, bodyHtml)) return null;
  const raw = bodyText ?? bodyHtml?.replace(/<[^>]+>/g, " ") ?? "";
  const beforeQuote = raw.split(/\n\s*(?:On\s+.{1,80}\s+wrote:|From:\s|-----\s*Original Message\s*-----|>\s)/i)[0] ?? raw;
  const lines = beforeQuote.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const result = lines.slice(-12).join("\n").slice(0, 1_000).trim();
  return result || null;
}

function sourceEvidence(input: UnmatchedContactCandidateInput, content: CandidateContent): CandidateSource {
  return {
    mailboxUserId: input.mailboxUserId,
    gmailMessageId: input.gmailMessageId,
    subject: input.subject,
    sentAt: input.sentAt.toISOString(),
    excerpt: cappedExcerpt(content.bodyText, content.bodyHtml),
    signatureBlock: signatureBlock(content.bodyText, content.bodyHtml),
  };
}

function payloadWithEvidence(
  payload: Record<string, unknown>,
  source: CandidateSource,
): Record<string, unknown> {
  const prior = Array.isArray(payload.sourceMessages) ? payload.sourceMessages : [];
  const alreadyPresent = prior.some(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      (entry as Record<string, unknown>).gmailMessageId === source.gmailMessageId &&
      (entry as Record<string, unknown>).mailboxUserId === source.mailboxUserId,
  );
  return {
    ...payload,
    sourceMessages: alreadyPresent ? prior : [...prior, source],
  };
}

function scorePayload(score: ContactCandidateScore, scoredAt = new Date()): Record<string, unknown> {
  return {
    likelihood: score.likelihood,
    category: score.category,
    suggestedFirstName: score.suggestedFirstName,
    suggestedLastName: score.suggestedLastName,
    suggestedTitle: score.suggestedTitle,
    suggestedOrganizationName: score.suggestedOrganizationName,
    suggestedOrganizationId: score.suggestedOrganizationId,
    rationale: score.rationale,
    model: "claude-haiku-5-5",
    scoredAt: scoredAt.toISOString(),
  };
}

async function pendingCandidateFor(senderEmail: string): Promise<PendingCandidate | null> {
  const rows = await db
    .select({
      id: emailProposals.id,
      updatedAt: emailProposals.updatedAt,
      payload: emailProposals.payload,
    })
    .from(emailProposals)
    .where(
      and(
        eq(emailProposals.kind, "contact_candidate"),
        eq(emailProposals.status, "pending"),
        eq(sql`lower(${emailProposals.subjectEmail})`, senderEmail),
      ),
    )
    .limit(1);
  const row = rows[0];
  return row
    ? { id: row.id, updatedAt: row.updatedAt, payload: row.payload as Record<string, unknown> }
    : null;
}

async function candidateContext(senderEmail: string): Promise<{
  staffHasCorresponded: boolean;
  crmThreadOrMeetingCount: number;
  matchedOrganization: { id: string; name: string } | null;
}> {
  const domain = emailDomain(senderEmail);
  const [correspondence, skippedCorrespondence, emailThreads, meetings, matchedOrganizations] =
    await Promise.all([
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(emailMessages)
        .where(
          and(
            eq(emailMessages.direction, "sent"),
            eq(emailMessages.isDraft, false),
            // Parenthesized: drizzle's and() does not wrap each condition.
            sql`(${senderEmail} = ANY(COALESCE(${emailMessages.toEmails}, '{}'::text[]))
              OR ${senderEmail} = ANY(COALESCE(${emailMessages.ccEmails}, '{}'::text[]))
              OR ${senderEmail} = ANY(COALESCE(${emailMessages.bccEmails}, '{}'::text[])))`,
          ),
        ),
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(emailSyncSkip)
        .where(
          and(
            eq(emailSyncSkip.isDraft, false),
            sql`(${senderEmail} = ANY(COALESCE(${emailSyncSkip.toAddrs}, '{}'::text[]))
              OR ${senderEmail} = ANY(COALESCE(${emailSyncSkip.ccAddrs}, '{}'::text[]))
              OR ${senderEmail} = ANY(COALESCE(${emailSyncSkip.bccAddrs}, '{}'::text[])))`,
          ),
        ),
      db
        .select({ count: sql<number>`count(distinct ${emailMessages.gmailThreadId})::int` })
        .from(emailMessages)
        .where(
          sql`${emailMessages.isDraft} = false AND (${senderEmail} = lower(${emailMessages.fromEmail})
            OR ${senderEmail} = ANY(COALESCE(${emailMessages.toEmails}, '{}'::text[]))
            OR ${senderEmail} = ANY(COALESCE(${emailMessages.ccEmails}, '{}'::text[]))
            OR ${senderEmail} = ANY(COALESCE(${emailMessages.bccEmails}, '{}'::text[])))`,
        ),
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(calendarEvents)
        .where(
          sql`${senderEmail} = ANY(
            ARRAY(SELECT lower(address) FROM unnest(COALESCE(${calendarEvents.attendeeEmails}, '{}'::text[])) AS address)
          )`,
        ),
      domain
        ? db
            .select({ id: organizations.id, name: organizations.name })
            .from(organizations)
            .where(
              and(
                isNull(organizations.archivedAt),
                eq(sql`lower(${organizations.emailDomain})`, domain),
              ),
            )
            .limit(1)
        : Promise.resolve([]),
    ]);
  return {
    staffHasCorresponded:
      Number(correspondence[0]?.count ?? 0) + Number(skippedCorrespondence[0]?.count ?? 0) > 0,
    crmThreadOrMeetingCount:
      Number(emailThreads[0]?.count ?? 0) + Number(meetings[0]?.count ?? 0),
    matchedOrganization: matchedOrganizations[0] ?? null,
  };
}

async function updateCandidate(
  candidate: PendingCandidate,
  source: CandidateSource,
  score: ContactCandidateScore | null,
  input: UnmatchedContactCandidateInput,
): Promise<void> {
  const payload = payloadWithEvidence(
    score ? { ...candidate.payload, ...scorePayload(score) } : candidate.payload,
    source,
  );
  await db
    .update(emailProposals)
    .set({
      subjectName: score
        ? [score.suggestedFirstName, score.suggestedLastName].filter(Boolean).join(" ") || input.senderName
        : input.senderName,
      subjectDomain: emailDomain(input.senderEmail),
      emailSentAt: input.sentAt,
      payload,
      updatedAt: new Date(),
    })
    .where(eq(emailProposals.id, candidate.id));
}

async function createCandidate(
  input: UnmatchedContactCandidateInput,
  source: CandidateSource,
  score: ContactCandidateScore,
): Promise<void> {
  const candidatePayload = payloadWithEvidence(scorePayload(score), source);
  const inserted = await db
    .insert(emailProposals)
    .values({
      id: newId(),
      mailboxUserId: input.mailboxUserId,
      kind: "contact_candidate",
      status: "pending",
      dedupeKey: `contact_candidate:${normalizeEmail(input.senderEmail)}`,
      subjectEmail: normalizeEmail(input.senderEmail),
      subjectName:
        [score.suggestedFirstName, score.suggestedLastName].filter(Boolean).join(" ") ||
        input.senderName,
      subjectDomain: emailDomain(input.senderEmail),
      emailSentAt: input.sentAt,
      // Contact candidates are scored by their dedicated pipeline. They must
      // never enter the general proposal-action generator.
      proposedActions: [],
      actionsAnalyzedAt: new Date(),
      actionsModel: "contact-candidate-score",
      payload: candidatePayload,
    })
    .onConflictDoNothing()
    .returning({ id: emailProposals.id });
  // Concurrent mailbox syncs can discover the same sender together. The
  // team-wide partial unique index keeps one pending candidate; append this
  // evidence to the winner rather than losing the second source message.
  if (inserted.length === 0) {
    const winner = await pendingCandidateFor(normalizeEmail(input.senderEmail));
    if (winner) await updateCandidate(winner, source, score, input);
  }
}

/**
 * Best-effort candidate enrichment for a received, unmatched message.
 * It does not retain the message body: evidence is saved only after the
 * score clears the review threshold (or on an already-pending candidate).
 */
export async function processUnmatchedContactCandidate(
  input: UnmatchedContactCandidateInput,
): Promise<void> {
  const senderEmail = normalizeEmail(input.senderEmail);
  try {
    const [internalDomains, suppression, pending] = await Promise.all([
      loadInternalDomains(),
      db
        .select({ senderEmail: emailContactCandidateSuppressions.senderEmail })
        .from(emailContactCandidateSuppressions)
        .where(eq(emailContactCandidateSuppressions.senderEmail, senderEmail))
        .limit(1),
      pendingCandidateFor(senderEmail),
    ]);

    const preliminary = prefilterContactCandidate({
      sender: senderEmail,
      headers: input.headers,
      internalDomains,
      isSuppressed: suppression.length > 0,
      hasPendingCandidate: !!pending,
    });
    if (!preliminary.eligible && preliminary.reason !== "pending_exists") return;

    const content = await input.fetchContent();
    const decision = prefilterContactCandidate({
      sender: senderEmail,
      headers: input.headers,
      subject: input.subject,
      bodyText: content.bodyText,
      bodyHtml: content.bodyHtml,
      internalDomains,
      isSuppressed: suppression.length > 0,
      hasPendingCandidate: !!pending,
    });
    if (!decision.eligible && decision.reason !== "pending_exists") return;

    const source = sourceEvidence(input, content);
    const priorScoreAt =
      typeof pending?.payload.scoredAt === "string"
        ? new Date(pending.payload.scoredAt)
        : pending?.updatedAt;
    const needsRescore =
      !!pending &&
      (!priorScoreAt ||
        Number.isNaN(priorScoreAt.getTime()) ||
        Date.now() - priorScoreAt.getTime() > RESCORE_AFTER_MS);
    if (pending && !needsRescore) {
      await updateCandidate(pending, source, null, input);
      return;
    }
    if (!(await tryConsumeScoringBudget())) return;

    const context = await candidateContext(senderEmail);
    const score = await scoreContactCandidate({
      senderName: input.senderName,
      senderEmail,
      signatureBlock: source.signatureBlock,
      subject: input.subject,
      bodyExcerpt: source.excerpt,
      ...context,
    });
    if (!score || score.likelihood < 50) {
      if (pending) await updateCandidate(pending, source, null, input);
      return;
    }
    if (pending) {
      await updateCandidate(pending, source, score, input);
    } else {
      await createCandidate(input, source, score);
    }
  } catch (error) {
    logger.warn(
      { err: error, gmailMessageId: input.gmailMessageId, mailboxUserId: input.mailboxUserId },
      "Contact candidate processing failed; Gmail sync continues",
    );
  }
}

/** Queue candidate work outside the sync cursor and keep the queue bounded. */
export function queueUnmatchedContactCandidate(input: UnmatchedContactCandidateInput): void {
  void candidateWork(() => processUnmatchedContactCandidate(input));
}

export const CONTACT_CANDIDATE_RESCORE_AFTER_MS = RESCORE_AFTER_MS;
