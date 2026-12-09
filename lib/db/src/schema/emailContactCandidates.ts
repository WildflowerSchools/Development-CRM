import { sql } from "drizzle-orm";
import { check, date, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { users } from "./users";

/** Senders a reviewer dismissed from the People worth knowing queue. */
export const emailContactCandidateSuppressions = pgTable(
  "email_contact_candidate_suppressions",
  {
    senderEmail: text("sender_email").primaryKey(),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
);

/** Durable, cross-instance daily budget for candidate-scoring model calls. */
export const emailContactCandidateDailyUsage = pgTable(
  "email_contact_candidate_daily_usage",
  {
    usageDate: date("usage_date", { mode: "string" }).primaryKey(),
    scoringCalls: integer("scoring_calls").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("email_contact_candidate_daily_usage_nonnegative", sql`${t.scoringCalls} >= 0`)],
);
