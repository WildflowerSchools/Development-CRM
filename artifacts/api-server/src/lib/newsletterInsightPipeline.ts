import { db } from "@workspace/db";
import {
  emailProposals,
  newsletterInsightDedupe,
  organizations,
  people,
} from "@workspace/db/schema";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import pLimit from "p-limit";
import { newId } from "./helpers";
import { logger } from "./logger";
import {
  extractNewsletterInsights,
  type NewsletterInsight,
} from "./newsletterInsightExtraction";
import {
  tryConsumeNewsletterExtractionBudget,
  tryConsumeNewsletterTriageBudget,
} from "./newsletterInsightBudget";
import { triageNewsletter } from "./newsletterInsightTriage";

const newsletterWork = pLimit(1);

export type NewsletterInsightContent = {
  bodyText: string | null;
  bodyHtml: string | null;
};

export type NewsletterInsightInput = {
  mailboxUserId: string;
  gmailMessageId: string;
  sender: string;
  subject: string | null;
  snippet: string | null;
  sentAt: Date;
  messageIdHeader: string | null;
  fetchContent: () => Promise<NewsletterInsightContent>;
};

type CrmLinks = {
  organizations: Array<{ id: string; name: string }>;
  people: Array<{ id: string; name: string }>;
};

function normalized(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function bodyText(content: NewsletterInsightContent): string | null {
  const raw = content.bodyText ?? content.bodyHtml?.replace(/<[^>]+>/g, " ") ?? "";
  const text = raw.replace(/\s+/g, " ").trim();
  return text || null;
}

export function newsletterMessageIdentity(input: Pick<
  NewsletterInsightInput,
  "messageIdHeader" | "sender" | "subject" | "sentAt"
>): string {
  const messageId = input.messageIdHeader?.trim().replace(/^<|>$/g, "");
  if (messageId) return `message-id:${messageId.toLowerCase()}`;
  return [
    "fallback",
    normalized(input.sender),
    normalized(input.subject ?? ""),
    input.sentAt.toISOString().slice(0, 10),
  ].join(":");
}

export function isBulkNewsletter(headers: Readonly<Record<string, string | null | undefined>>): boolean {
  if (headers["List-Unsubscribe"]?.trim() || headers["List-Id"]?.trim()) return true;
  return /(?:^|[\s,])(bulk|list)(?:$|[\s,])/i.test(headers.Precedence ?? "");
}

export function shouldQueueNewsletterInsight(input: {
  isDraft: boolean;
  summaryOnly: boolean;
  received: boolean;
  sender: string | null;
  headers: Readonly<Record<string, string | null | undefined>>;
  isGrantDigest: boolean;
}): boolean {
  return (
    !input.isDraft &&
    !input.summaryOnly &&
    input.received &&
    !!input.sender &&
    isBulkNewsletter(input.headers) &&
    !input.isGrantDigest
  );
}

async function claimMessage(identity: string): Promise<boolean> {
  const inserted = await db
    .insert(newsletterInsightDedupe)
    .values({ messageIdentity: identity })
    .onConflictDoNothing()
    .returning({ messageIdentity: newsletterInsightDedupe.messageIdentity });
  return inserted.length > 0;
}

async function activeCrmLinks(insight: NewsletterInsight): Promise<CrmLinks> {
  const organizationNames = [...new Set(insight.namedOrganizations.map(normalized).filter(Boolean))];
  const peopleNames = [...new Set(insight.namedPeople.map(normalized).filter(Boolean))];
  const organizationRows = organizationNames.length
    ? await db
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(
          and(
            isNull(organizations.archivedAt),
            inArray(sql`lower(trim(${organizations.name}))`, organizationNames),
          ),
        )
    : [];
  const personRows = peopleNames.length
    ? await db
        .select({ id: people.id, name: people.fullName })
        .from(people)
        .where(
          and(
            isNull(people.archivedAt),
            inArray(sql`lower(trim(${people.fullName}))`, peopleNames),
          ),
        )
    : [];
  return {
    organizations: organizationRows.flatMap((row) =>
      row.name ? [{ id: row.id, name: row.name }] : [],
    ),
    people: personRows.flatMap((row) =>
      row.name ? [{ id: row.id, name: row.name }] : [],
    ),
  };
}

function headlineKey(headline: string): string {
  return normalized(headline).slice(0, 240);
}

async function createInsightProposal(
  input: NewsletterInsightInput,
  identity: string,
  insight: NewsletterInsight,
): Promise<void> {
  const links = await activeCrmLinks(insight);
  await db
    .insert(emailProposals)
    .values({
      id: newId(),
      mailboxUserId: input.mailboxUserId,
      kind: "newsletter_insight",
      status: "pending",
      dedupeKey: `newsletter_insight:${identity}:${headlineKey(insight.headline)}`,
      subjectEmail: input.sender,
      subjectName: insight.headline,
      emailSentAt: input.sentAt,
      proposedActions: [],
      actionsAnalyzedAt: new Date(),
      actionsModel: "newsletter-insight-extraction",
      payload: {
        headline: insight.headline,
        summary: insight.summary,
        whyItMatters: insight.whyItMatters,
        topic: insight.topic,
        sourceUrl: insight.sourceUrl,
        sender: input.sender,
        subject: input.subject,
        sentAt: input.sentAt.toISOString(),
        sourceGmailIds: [
          {
            mailboxUserId: input.mailboxUserId,
            gmailMessageId: input.gmailMessageId,
          },
        ],
        matchedOrganizations: links.organizations,
        matchedPeople: links.people,
      },
    })
    .onConflictDoNothing();
}

/**
 * Best-effort processing for one bulk-message identity. The ledger is claimed
 * before any model work so copies delivered to other staff mailboxes cannot
 * create duplicate proposals or consume duplicate budget.
 */
export async function processNewsletterInsight(
  input: NewsletterInsightInput,
): Promise<void> {
  try {
    const identity = newsletterMessageIdentity(input);
    if (!(await claimMessage(identity))) return;
    if (!(await tryConsumeNewsletterTriageBudget())) return;

    const triage = await triageNewsletter({
      sender: input.sender,
      subject: input.subject,
      snippet: input.snippet,
    });
    if (!triage?.relevant) return;
    if (!(await tryConsumeNewsletterExtractionBudget())) return;

    const content = await input.fetchContent();
    const extracted = await extractNewsletterInsights({
      sender: input.sender,
      subject: input.subject,
      body: bodyText(content),
    });
    if (!extracted) return;
    for (const insight of extracted.insights.slice(0, 3)) {
      await createInsightProposal(input, identity, insight);
    }
  } catch (error) {
    logger.warn(
      {
        err: error,
        gmailMessageId: input.gmailMessageId,
        mailboxUserId: input.mailboxUserId,
      },
      "Newsletter insight processing failed; Gmail sync continues",
    );
  }
}

/** Queue work outside the cursor-critical Gmail sync path. */
export function queueNewsletterInsight(input: NewsletterInsightInput): void {
  void newsletterWork(() => processNewsletterInsight(input));
}
