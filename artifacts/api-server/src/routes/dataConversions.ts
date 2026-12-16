import { Router, type IRouter, type Request, type Response } from "express";
import {
  getDataConversionRun,
  listMigrationState,
  markDataConversionApplied,
  pool,
  runDataConversion,
  runStartupSchemaMigrations,
} from "@workspace/db";
import { requireAuth } from "../middlewares/requireAuth";
import { getAppUser } from "../lib/appRequest";
import { logger } from "../lib/logger";

const router: IRouter = Router();
router.use("/admin/data-conversions", requireAuth);

function admin(req: Request, res: Response): string | null {
  const user = getAppUser(req);
  if (!user || user.role !== "admin") { res.status(403).json({ error: "admin_required" }); return null; }
  return user.id;
}
function failure(res: Response, error: unknown) {
  res.status(400).json({ error: error instanceof Error ? error.message : "conversion_failed" });
}

router.get("/admin/data-conversions", async (req, res): Promise<void> => {
  if (!admin(req, res)) return;
  res.json(await listMigrationState(pool));
});

router.get("/admin/data-conversions/runs/:id", async (req, res): Promise<void> => {
  if (!admin(req, res)) return;
  const row = await getDataConversionRun(pool, req.params.id);
  if (!row) { res.status(404).json({ error: "not_found" }); return; }
  res.json(row);
});

// Applies schema files whose required data conversions are now journaled, without a restart.
// Literal routes come before the :file routes so they are never read as a file name.
router.post("/admin/data-conversions/apply-waiting-schema", async (req, res): Promise<void> => {
  if (!admin(req, res)) return;
  try {
    const applied: string[] = [];
    await runStartupSchemaMigrations(pool, (message, fields) => {
      logger.info(fields ?? {}, message);
      const file = (fields as { file?: string } | undefined)?.file;
      if (message === "Applied schema migration" && file) applied.push(file);
    });
    res.json({ applied, state: await listMigrationState(pool) });
  } catch (error) { failure(res, error); }
});

router.post("/admin/data-conversions/:file/mark-applied", async (req, res): Promise<void> => {
  const actor = admin(req, res); if (!actor) return;
  const note = typeof req.body?.note === "string" ? req.body.note : "";
  if (!note.trim()) { res.status(400).json({ error: "note_required" }); return; }
  try { res.json({ id: await markDataConversionApplied(pool, req.params.file, actor, note) }); }
  catch (error) { failure(res, error); }
});

router.post("/admin/data-conversions/:file/dry-run", async (req, res): Promise<void> => {
  const actor = admin(req, res); if (!actor) return;
  try { res.json({ id: await runDataConversion(pool, req.params.file, actor, "dry_run") }); }
  catch (error) { failure(res, error); }
});

router.post("/admin/data-conversions/:file/run", async (req, res): Promise<void> => {
  const actor = admin(req, res); if (!actor) return;
  try { res.json({ id: await runDataConversion(pool, req.params.file, actor, "run") }); }
  catch (error) { failure(res, error); }
});

export default router;
