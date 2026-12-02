import { Router, type IRouter } from "express";
import { eq, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { networkSchoolEmailDomains } from "@workspace/db/schema";
import {
  GetNetworkSchoolEmailDomainsResponse,
  UpdateNetworkSchoolEmailDomainsBody,
} from "@workspace/api-zod";
import { requireAuth } from "../middlewares/requireAuth";
import { requireAdmin } from "../lib/archive";
import { asyncHandler, parseOrBadRequest } from "../lib/helpers";
import { auditActivityMutation } from "../lib/activityMutations";

const router: IRouter = Router();
router.use(requireAuth);

router.get("/network-school-email-domains", asyncHandler(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const [row] = await db.select().from(networkSchoolEmailDomains)
    .where(eq(networkSchoolEmailDomains.id, "singleton"));
  // GET is read-only. An absent seed must never reappear after an admin removal.
  res.json(GetNetworkSchoolEmailDomainsResponse.parse({
    domains: row?.domains ?? [], updatedAt: row?.updatedAt.toISOString() ?? null,
  }));
}));

router.put("/network-school-email-domains", asyncHandler(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const body = parseOrBadRequest(UpdateNetworkSchoolEmailDomainsBody.strict(), req.body, res);
  if (!body) return;
  const domains = [...new Set(body.domains.map(domain => domain.toLowerCase()))].sort();
  const row = await db.transaction(async tx => {
    // Serialize first insert as well as later edits, keeping the audit before
    // image accurate even when two admins save before the singleton is seeded.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('network_school_email_domains'))`);
    const [before] = await tx.select().from(networkSchoolEmailDomains)
      .where(eq(networkSchoolEmailDomains.id, "singleton")).for("update");
    const [saved] = await tx.insert(networkSchoolEmailDomains).values({ id: "singleton", domains })
      .onConflictDoUpdate({ target: networkSchoolEmailDomains.id, set: { domains, updatedAt: new Date() } })
      .returning();
    await auditActivityMutation(tx, req, "ui", "network_school_email_domains", before, saved);
    return saved;
  });
  res.json(GetNetworkSchoolEmailDomainsResponse.parse({
    domains: row.domains, updatedAt: row.updatedAt.toISOString(),
  }));
}));

export default router;
