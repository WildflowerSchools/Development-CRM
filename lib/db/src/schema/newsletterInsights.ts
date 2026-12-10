import { sql } from "drizzle-orm";
import { check, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * Cross-mailbox idempotency ledger for newsletter processing. The pipeline
 * derives messageIdentity from the Message-ID header when available, otherwise
 * its normalized sender, subject, and sent date fallback.
 */
export const newsletterInsightDedupe = pgTable(
  "newsletter_insight_dedupe",
  {
    messageIdentity: text("message_identity").primaryKey(),
    processedAt: timestamp("processed_at", { withTimezone: true }).notNull().defaultNow(),
  },
);

/** Durable, cross-instance daily model budgets for newsletter triage/extraction. */
export const newsletterInsightDailyUsage = pgTable(
  "newsletter_insight_daily_usage",
  {
    usageDate: text("usage_date").primaryKey(),
    triageCalls: integer("triage_calls").notNull().default(0),
    extractionCalls: integer("extraction_calls").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "newsletter_insight_daily_usage_nonnegative",
      sql`${t.triageCalls} >= 0 AND ${t.extractionCalls} >= 0`,
    ),
  ],
);
