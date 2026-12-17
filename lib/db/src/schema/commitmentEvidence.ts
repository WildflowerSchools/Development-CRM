import { sql } from "drizzle-orm";
import {
  check,
  date,
  foreignKey,
  index,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { commitmentEvidenceLevelEnum } from "./_enums";
import { opportunitiesAndPledges } from "./opportunitiesAndPledges";
import { users } from "./users";

/**
 * Evidence behind a donor's commitment, one row per piece of evidence, kept
 * as history when a commitment moves up a level (verbal, then an email, then
 * a signed agreement). The app archives rows and never deletes them; they go
 * with their opportunity only if the opportunity itself is hard-deleted
 * (which the app never does).
 *
 * - verbal: evidence_date plus who heard it (a CRM user, or a name).
 * - informal_written: a link to the email or message, stored the way the
 *   grant letter is (url + filename).
 * - formal_agreement: the signed agreement; recording one also sets the
 *   opportunity's grant letter, which keeps the existing grant-letter rules.
 *
 * The opportunity's commitment_evidence_level is derived from these rows and
 * the grant letter (see applyDerivedOppFields).
 *
 * Constraint names are spelled out because Postgres truncates names over 63
 * characters, and a Drizzle default that differs from the migration's name
 * makes a publish drop and recreate the constraint.
 */
export const commitmentEvidence = pgTable(
  "commitment_evidence",
  {
    id: text("id").primaryKey(),
    opportunityId: text("opportunity_id").notNull(),
    level: commitmentEvidenceLevelEnum("level").notNull(),
    evidenceDate: date("evidence_date").notNull(),
    heardByUserId: text("heard_by_user_id"),
    heardByName: text("heard_by_name"),
    evidenceUrl: text("evidence_url"),
    evidenceFilename: text("evidence_filename"),
    note: text("note"),
    recordedByUserId: text("recorded_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: "commitment_evidence_opportunity_id_fkey",
      columns: [t.opportunityId],
      foreignColumns: [opportunitiesAndPledges.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "commitment_evidence_heard_by_user_id_fkey",
      columns: [t.heardByUserId],
      foreignColumns: [users.id],
    }).onDelete("set null"),
    foreignKey({
      name: "commitment_evidence_recorded_by_user_id_fkey",
      columns: [t.recordedByUserId],
      foreignColumns: [users.id],
    }).onDelete("set null"),
    check(
      "commitment_evidence_verbal_heard_by",
      sql`${t.level} <> 'verbal' OR ${t.heardByUserId} IS NOT NULL OR NULLIF(btrim(${t.heardByName}), '') IS NOT NULL`,
    ),
    check(
      "commitment_evidence_written_link",
      sql`${t.level} = 'verbal' OR NULLIF(btrim(${t.evidenceUrl}), '') IS NOT NULL`,
    ),
    index("commitment_evidence_opportunity_idx").on(
      t.opportunityId,
      t.archivedAt,
    ),
  ],
);

export type CommitmentEvidence = typeof commitmentEvidence.$inferSelect;
