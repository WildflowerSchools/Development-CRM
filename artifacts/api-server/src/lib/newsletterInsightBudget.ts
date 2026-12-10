import { db } from "@workspace/db";
import { newsletterInsightDailyUsage } from "@workspace/db/schema";
import { lt, sql } from "drizzle-orm";
import { logger } from "./logger";

type NewsletterPass = "triage" | "extraction";

const ENVIRONMENT_CAP: Record<NewsletterPass, string> = {
  triage: "NEWSLETTER_TRIAGE_DAILY_CAP",
  extraction: "NEWSLETTER_EXTRACT_DAILY_CAP",
};

const DEFAULT_CAP: Record<NewsletterPass, number> = {
  triage: 300,
  extraction: 40,
};

let loggedCap: string | null = null;

export function newsletterDailyCap(pass: NewsletterPass): number {
  const configured = process.env[ENVIRONMENT_CAP[pass]]?.trim();
  if (!configured) return DEFAULT_CAP[pass];
  const parsed = Number(configured);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_CAP[pass];
}

async function tryConsumeNewsletterBudget(
  pass: NewsletterPass,
  now = new Date(),
): Promise<boolean> {
  const usageDate = now.toISOString().slice(0, 10);
  const cap = newsletterDailyCap(pass);
  const logKey = `${pass}:${usageDate}`;
  if (cap === 0) {
    if (loggedCap !== logKey) {
      loggedCap = logKey;
      logger.info({ cap, pass, usageDate }, "Newsletter insight daily cap reached");
    }
    return false;
  }

  const countColumn =
    pass === "triage"
      ? newsletterInsightDailyUsage.triageCalls
      : newsletterInsightDailyUsage.extractionCalls;
  const [row] = await db
    .insert(newsletterInsightDailyUsage)
    .values(
      pass === "triage"
        ? { usageDate, triageCalls: 1 }
        : { usageDate, extractionCalls: 1 },
    )
    .onConflictDoUpdate({
      target: newsletterInsightDailyUsage.usageDate,
      set:
        pass === "triage"
          ? {
              triageCalls: sql`${newsletterInsightDailyUsage.triageCalls} + 1`,
              updatedAt: now,
            }
          : {
              extractionCalls: sql`${newsletterInsightDailyUsage.extractionCalls} + 1`,
              updatedAt: now,
            },
      where: lt(countColumn, cap),
    })
    .returning({ usageDate: newsletterInsightDailyUsage.usageDate });
  if (row) return true;
  if (loggedCap !== logKey) {
    loggedCap = logKey;
    logger.info({ cap, pass, usageDate }, "Newsletter insight daily cap reached");
  }
  return false;
}

export function tryConsumeNewsletterTriageBudget(now?: Date): Promise<boolean> {
  return tryConsumeNewsletterBudget("triage", now);
}

export function tryConsumeNewsletterExtractionBudget(now?: Date): Promise<boolean> {
  return tryConsumeNewsletterBudget("extraction", now);
}
