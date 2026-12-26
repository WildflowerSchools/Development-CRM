import { Router, type IRouter } from "express";
import rateLimit from "express-rate-limit";
import { runDueBackgroundJobs } from "../lib/backgroundJobs";
import { isOurGithubWorkflow } from "../lib/githubActionsIdentity";
import { asyncHandler } from "../lib/helpers";

export const BACKGROUND_JOBS_WAKE_PATH = "/integrations/background-jobs/wake";
export const BACKGROUND_JOBS_AUDIENCE = "wfcrm-background-jobs";

/** Replit's proxy has carried requests of about two minutes; stay under that. */
const MAX_WAIT_MS = 100_000;

const router: IRouter = Router();
const limiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 60,
  standardHeaders: "draft-7",
  legacyHeaders: false,
});

router.post(
  BACKGROUND_JOBS_WAKE_PATH,
  limiter,
  asyncHandler(async (req, res) => {
    const token = /^Bearer\s+(\S+)$/i.exec(req.get("authorization") ?? "")?.[1];
    if (
      !token ||
      !(await isOurGithubWorkflow(token, BACKGROUND_JOBS_AUDIENCE))
    ) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    res.json(await runDueBackgroundJobs(MAX_WAIT_MS));
  }),
);

export default router;
