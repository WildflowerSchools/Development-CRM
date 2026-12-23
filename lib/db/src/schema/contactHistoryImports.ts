import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { users } from "./users";

/**
 * Work list for contact history imports: one row per linked email address,
 * connected staff account and source (Gmail or Google Calendar). Rows are
 * written in the transaction that links the address, so an import survives an
 * API restart or a replaced app instance. A row is done when completed_at is
 * set; linking the address again resets it.
 *
 * Constraint names are spelled out to match the migration exactly.
 */
export const contactHistoryImports = pgTable(
  "contact_history_imports",
  {
    /** Trimmed and lower-cased. */
    emailAddress: text("email_address").notNull(),
    mailboxUserId: text("mailbox_user_id").notNull(),
    source: text("source").$type<"gmail" | "calendar">().notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** Counted when an attempt starts, so one that dies with the API counts. */
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    lastError: text("last_error"),
  },
  (t) => [
    primaryKey({
      name: "contact_history_imports_pkey",
      columns: [t.emailAddress, t.mailboxUserId, t.source],
    }),
    foreignKey({
      name: "contact_history_imports_mailbox_user_id_fkey",
      columns: [t.mailboxUserId],
      foreignColumns: [users.id],
    }).onDelete("cascade"),
    check(
      "contact_history_imports_source_check",
      sql`${t.source} IN ('gmail', 'calendar')`,
    ),
  ],
);

export type ContactHistoryImport = typeof contactHistoryImports.$inferSelect;
