import { Router, type IRouter } from "express";
import { pool, listMigrationState, markDataConversionApplied, runDataConversion } from "@workspace/db";
import { requireAuth } from "../middlewares/requireAuth";
import { getAppUser } from "../lib/appRequest";

const router: IRouter = Router();
router.use(requireAuth);
function admin(req: Parameters<IRouter["get"]>[1] extends never ? never : any, res: any): string | null {
  const user = getAppUser(req);
  if (!user || user.role !== "admin") { res.status(403).json({ error: "admin_required" }); return null; }
  return user.id;
}
router.get("/admin/data-conversions", async (req, res): Promise<void> => {
  if (!admin(req, res)) return;
  res.json(await listMigrationState(pool));
});
router.get("/admin/data-conversions/runs/:id", async (req, res): Promise<void> => {
  if (!admin(req, res)) return;
  const [row] = (await pool.query("SELECT * FROM crm_data_conversion_runs WHERE id=$1", [req.params.id])).rows;
  if (!row) { res.status(404).json({ error: "not_found" }); return; }
  res.json(row);
});
router.post("/admin/data-conversions/:file/:mode", async (req, res): Promise<void> => {
  const actor = admin(req, res); if (!actor) return;
  const mode = req.params.mode === "dry-run" ? "dry_run" : req.params.mode === "run" ? "run" : null;
  if (!mode) { res.status(400).json({ error: "invalid_mode" }); return; }
  try { res.json({ id: await runDataConversion(pool, req.params.file, actor, mode) }); }
  catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : "conversion_failed" }); }
});
router.post("/admin/data-conversions/:file/mark-applied", async (req, res): Promise<void> => {
  const actor = admin(req, res); if (!actor) return;
  const note = typeof req.body?.note === "string" ? req.body.note : "";
  if (!note.trim()) { res.status(400).json({ error: "note_required" }); return; }
  try { res.json({ id: await markDataConversionApplied(pool, req.params.file, actor, note) }); }
  catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : "conversion_failed" }); }
});
export default router;
