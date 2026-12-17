import { Router, type IRouter } from "express";
import { handleChiefOfStaffRequest, CRM_MCP_PATH } from "../routes/chiefOfStaffMcp";
import { resolveChiefMcpPrincipal } from "../lib/chiefOfStaffPrincipal";
import { ActivityMutationError } from "../lib/activityMutations";

/**
 * Test stand-in for the per-person CRM connector route. Production verifies a
 * Clerk OAuth token and resolves its subject with resolveChiefMcpPrincipal on
 * every request; here the bearer value is the CRM user's Clerk id, resolved
 * the same way, so role changes and archiving take effect per request.
 */
const router: IRouter = Router();
router.post(CRM_MCP_PATH, async (req, res) => {
  const clerkId = /^Bearer\s+(\S+)$/i.exec(req.get("authorization") ?? "")?.[1];
  if (!clerkId) { res.status(401).json({ error: "unauthorized" }); return; }
  let principal;
  try {
    principal = await resolveChiefMcpPrincipal(clerkId);
  } catch (error) {
    const status = error instanceof ActivityMutationError ? error.status : 503;
    res.status(status).json({ error: status === 403 ? "crm_account_forbidden" : "crm_account_unavailable" });
    return;
  }
  const response = await handleChiefOfStaffRequest(req.body, principal);
  if (response === null) { res.status(202).end(); return; }
  res.json(response);
});
export default router;
