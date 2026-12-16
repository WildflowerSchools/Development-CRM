import { index, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { users } from "./users";

/**
 * Best-effort connector retry ledger. Commands tolerate this table being
 * absent during the publish window; the separately ordered migration creates
 * it before connector retries are relied on.
 */
export const connectorRequestDeduplication = pgTable(
  "connector_request_deduplication",
  {
    actorUserId: text("actor_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    entityType: text("entity_type").notNull(),
    requestId: text("request_id").notNull(),
    entityId: text("entity_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.actorUserId, t.entityType, t.requestId] }),
    index("connector_request_deduplication_created_at_idx").on(t.createdAt),
  ],
);
