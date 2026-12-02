/**
 * One real, synthetic Process notes core preview against the configured DEV DB.
 * Run from repo root:
 * NODE_ENV=development pnpm --filter @workspace/api-server exec tsx src/scripts/smoke-meeting-processing-dev.ts --development-only
 * No production URL/credentials, no sync, no task application. Removes only its
 * own synthetic note/calendar/person fixtures; never edits the fallback setting.
 */
import { randomUUID } from "node:crypto";
import { logger } from "../lib/logger";

async function main() {
  if (process.env.NODE_ENV !== "development" || process.env.REPLIT_DEPLOYMENT === "1" ||
      !process.argv.includes("--development-only")) {
    throw new Error("Run explicitly in the development workspace only.");
  }
  const { db, pool } = await import("@workspace/db");
  const { meetingNotes, calendarEvents, people, meetingNextStepSettings, users } = await import("@workspace/db/schema");
  const { eq, and, isNull, inArray } = await import("drizzle-orm");
  const { buildMeetingProposals } = await import("../lib/meetingProcessing");
  const id = `dev-ai-smoke-${randomUUID()}`;
  const source = "We agreed that our team will research the sample enrollment figures before preparing a follow-up. Please research the sample enrollment figures.";
  const startedAt = Date.now();
  try {
    const [owner] = await db.select({ id: users.id, role: users.role }).from(meetingNextStepSettings)
      .innerJoin(users, eq(users.id, meetingNextStepSettings.assigneeUserId))
      .where(and(eq(meetingNextStepSettings.id, "singleton"), isNull(users.archivedAt),
        inArray(users.role, ["admin", "team_member", "finance"])));
    if (!owner) throw new Error("Configure an active fallback owner in development before the smoke run.");
    await db.insert(people).values({ id, fullName: "Synthetic Process Notes Test Guest" });
    await db.insert(calendarEvents).values({
      id, calendarUserId: owner.id, gcalCalendarId: "dev-smoke", gcalEventId: id,
      summary: "Synthetic Process Notes Test", startAt: new Date("2026-11-01T12:00:00Z"),
      endAt: new Date("2026-11-01T13:00:00Z"),
    });
    const [note] = await db.insert(meetingNotes).values({
      id, creatorUserId: owner.id, calendarEventId: id, personIds: [id],
      meetingDate: new Date("2026-11-01T12:00:00Z"), manualNotes: "Saved synthetic notes remain unchanged.",
    }).returning();
    const proposals = await buildMeetingProposals(note, source, owner, id);
    const [after] = await db.select().from(meetingNotes).where(eq(meetingNotes.id, id));
    if (JSON.stringify(after) !== JSON.stringify(note)) throw new Error("Preview unexpectedly changed its saved source.");
    if (!proposals.length || proposals.some(p => !p.assigneeUserId)) throw new Error("No owned proposals returned.");
    logger.info({
      success: true, durationMs: Date.now() - startedAt, proposals: proposals.length,
      kinds: [...new Set(proposals.map(p => p.kind ?? "task"))], notesUnchanged: true,
      applied: false, environment: "development",
    }, "development meeting processing smoke succeeded");
  } finally {
    await db.delete(meetingNotes).where(eq(meetingNotes.id, id));
    await db.delete(calendarEvents).where(eq(calendarEvents.id, id));
    await db.delete(people).where(eq(people.id, id));
    await pool.end();
  }
}
main().catch(() => {
  // Detailed sanitized diagnostics come from the shared AI boundary.
  logger.error("Development Process notes smoke run failed; no proposals applied.");
  process.exitCode = 1;
});
