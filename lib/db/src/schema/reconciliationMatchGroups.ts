import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import {
  qboTodoItemKindEnum,
  reconciliationGroupAdjustmentKindEnum,
  reconciliationGroupAdjustmentSourceEnum,
  reconciliationGroupMemberSourceTypeEnum,
} from "./_enums";
import { giftsAndPayments } from "./giftsAndPayments";
import { users } from "./users";

/**
 * A reconciliation group is a CRM-side annotation over immutable money
 * evidence. It deliberately has no amount or stored status: both are derived
 * from its active members and adjustments.
 */
export const reconciliationGroups = pgTable(
  "reconciliation_groups",
  {
    id: text("id").primaryKey(),
    note: text("note"),
    notFundraisingReason: text("not_fundraising_reason"),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedByUserId: text("updated_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (t) => [index("reconciliation_groups_active_idx").on(t.archivedAt)],
);

export const reconciliationGroupMembers = pgTable(
  "reconciliation_group_members",
  {
    id: text("id").primaryKey(),
    groupId: text("group_id")
      .notNull()
      .references(() => reconciliationGroups.id, { onDelete: "restrict" }),
    sourceType: reconciliationGroupMemberSourceTypeEnum("source_type").notNull(),
    sourceId: text("source_id").notNull(),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("reconciliation_group_members_active_source_uq")
      .on(t.sourceType, t.sourceId)
      .where(sql`${t.archivedAt} IS NULL`),
    index("reconciliation_group_members_group_active_idx").on(
      t.groupId,
      t.archivedAt,
    ),
  ],
);

export const qboTodoItems = pgTable(
  "qbo_todo_items",
  {
    id: text("id").primaryKey(),
    groupId: text("group_id")
      .notNull()
      .references(() => reconciliationGroups.id, { onDelete: "restrict" }),
    kind: qboTodoItemKindEnum("kind").notNull(),
    instructions: jsonb("instructions")
      .$type<{
        date?: string;
        amount?: string;
        payer?: string;
        memo?: string;
        account?: string;
        class?: string;
        location?: string;
        note?: string;
      }>()
      .notNull()
      .default({}),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    dismissedAt: timestamp("dismissed_at", { withTimezone: true }),
    dismissedByUserId: text("dismissed_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    dismissReason: text("dismiss_reason"),
  },
  (t) => [
    index("qbo_todo_items_group_idx").on(t.groupId),
    index("qbo_todo_items_dismissed_idx").on(t.dismissedAt),
  ],
);

/**
 * Fees without a synced source row (giving portals, DAFs, and manual
 * corrections). Gift-bound rows feed the per-gift accounting export; a
 * group-wide row remains reconciliation-only because it cannot be assigned to
 * one gift without inventing an allocation.
 */
export const reconciliationGroupAdjustments = pgTable(
  "reconciliation_group_adjustments",
  {
    id: text("id").primaryKey(),
    groupId: text("group_id")
      .notNull()
      .references(() => reconciliationGroups.id, { onDelete: "restrict" }),
    giftId: text("gift_id").references(() => giftsAndPayments.id, {
      onDelete: "restrict",
    }),
    kind: reconciliationGroupAdjustmentKindEnum("kind").notNull(),
    amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),
    source: reconciliationGroupAdjustmentSourceEnum("source").notNull(),
    note: text("note"),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (t) => [
    check("reconciliation_group_adjustments_amount_positive", sql`${t.amount} > 0`),
    check(
      "reconciliation_group_adjustments_manual_note",
      sql`${t.source} <> 'manual' OR NULLIF(btrim(${t.note}), '') IS NOT NULL`,
    ),
    index("reconciliation_group_adjustments_group_active_idx").on(
      t.groupId,
      t.archivedAt,
    ),
    index("reconciliation_group_adjustments_gift_active_idx").on(
      t.giftId,
      t.archivedAt,
    ),
  ],
);

/**
 * Conversion-only contradictions retained for a person to resolve. These are
 * not money links and never alter source evidence or a group's derived status.
 */
export const reconciliationGroupConversionReviews = pgTable(
  "reconciliation_group_conversion_reviews",
  {
    id: text("id").primaryKey(),
    groupId: text("group_id").notNull(),
    kind: text("kind").notNull(),
    details: jsonb("details").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // A person's decision closes the review; the row is kept for history.
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedByUserId: text("resolved_by_user_id"),
    resolutionNote: text("resolution_note"),
  },
  // Names match what Postgres gave these constraints when 0301 and 0305
  // created the table in production (a UNIQUE constraint, not a unique index,
  // and default *_fkey names). Drizzle's own names would make a publish drop
  // and recreate them.
  (t) => [
    unique("reconciliation_group_conversion_reviews_group_kind_uq").on(
      t.groupId,
      t.kind,
    ),
    foreignKey({
      name: "reconciliation_group_conversion_reviews_group_id_fkey",
      columns: [t.groupId],
      foreignColumns: [reconciliationGroups.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "reconciliation_group_conversion_review_resolved_by_user_id_fkey",
      columns: [t.resolvedByUserId],
      foreignColumns: [users.id],
    }).onDelete("set null"),
    index("reconciliation_group_conversion_reviews_group_idx").on(t.groupId),
  ],
);

