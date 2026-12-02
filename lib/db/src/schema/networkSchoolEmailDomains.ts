import { sql } from "drizzle-orm";
import { check, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/** CRM meeting qualification only. Never use this for staff/mail suppression. */
export const networkSchoolEmailDomains = pgTable("network_school_email_domains", {
  id: text("id").primaryKey().default("singleton"),
  domains: text("domains").array().notNull().default(sql`'{}'::text[]`),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  check("network_school_email_domains_singleton", sql`${t.id} = 'singleton'`),
]);
