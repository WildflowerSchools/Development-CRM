import { pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

/**
 * What the sync alert (api-server `lib/syncAlerts.ts`) remembers between
 * checks. Whether a sync is failing is read from that sync's own state row;
 * this only adds since when, and when the owner was last told. Both are null
 * while the sync is healthy.
 */
export const syncAlerts = pgTable(
  "sync_alerts",
  {
    /** e.g. "quickbooks", or "gmail:<user id>" for a per-person sync. */
    syncKey: text("sync_key").notNull(),
    failingSince: timestamp("failing_since", { withTimezone: true }),
    alertedAt: timestamp("alerted_at", { withTimezone: true }),
  },
  // Named to match the migration exactly.
  (t) => [primaryKey({ name: "sync_alerts_pkey", columns: [t.syncKey] })],
);
