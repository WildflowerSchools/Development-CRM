import { createHash, timingSafeEqual } from "node:crypto";
import { Router, type IRouter, type Request, type RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import {
  authorizationServerMetadataHandler,
  isClerkAuthInfo,
  mcpAuth,
  protectedResourceMetadataHandler,
} from "@clerk/mcp-tools/express";
import { CHIEF_INSTRUCTIONS, CHIEF_TOOLS, chiefOfStaffSchemas, type ChiefArgs, type ChiefToolName } from "../lib/chiefOfStaffSchemas";
import { readChiefOfStaffTool, type ChiefViewer } from "../lib/chiefOfStaffRead";
import { CHIEF_WRITE_TOOLS, chiefWriteSchemas, writeChiefOfStaffTool, type ChiefWriteName } from "../lib/chiefOfStaffWrites";
import { ActivityMutationError } from "../lib/activityMutations";
import { CHIEF_FEEDBACK_TOOLS, chiefFeedbackSchemas, canUseChiefFeedback, callChiefFeedback, type ChiefFeedbackName } from "../lib/chiefFeedback";
import { resolveChiefMcpPrincipal } from "../lib/chiefOfStaffPrincipal";
import { chiefToolAllowedForRole, chiefToolsForRole } from "../lib/chiefOfStaffToolAccess";
import { CHIEF_DATA_CONVERSION_TOOLS, callChiefDataConversion, chiefDataConversionSchemas, type ChiefDataConversionName } from "../lib/chiefDataConversions";
import { CHIEF_LOOKUP_TOOLS, callChiefLookup, chiefLookupSchemas, type ChiefLookupName } from "../lib/chiefLookupReads";
import { callChiefAction, chiefActionSchemas, chiefActionToolsForRole, type ChiefActionName } from "../lib/chiefAppActions";
import { resolveViewer } from "../lib/chiefOfStaffRead";
import { callChiefReconciliation, chiefReconciliationSchemas, type ChiefReconciliationName } from "../lib/chiefReconciliationTools";

export const CHIEF_MCP_PATH = "/integrations/chief-of-staff/mcp";
export const CRM_MCP_PATH = "/integrations/crm/mcp";
export const CRM_MCP_METADATA_PATH = "/.well-known/oauth-protected-resource/api/integrations/crm/mcp";
export const CRM_MCP_AUTHORIZATION_METADATA_PATH = "/.well-known/oauth-authorization-server";
const protocol = "2025-06-18";
const rpc = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string().max(200), z.number().finite(), z.null()]).optional(),
  method: z.string().max(100),
  params: z.unknown().optional(),
}).strip();
const digest = (s: string) => createHash("sha256").update(s).digest();

export const chiefAuthentication: RequestHandler = (req, res, next) => {
  const configured = process.env.CHIEF_OF_STAFF_MCP_AUTH_TOKEN?.trim();
  if (!configured) {
    res.status(503).json({ error: "chief_of_staff_mcp_not_configured" });
    return;
  }
  const supplied = /^Bearer\s+(\S+)$/i.exec(req.get("authorization") ?? "")?.[1];
  if (!supplied || !timingSafeEqual(digest(supplied), digest(configured))) {
    res.setHeader("WWW-Authenticate", 'Bearer realm="wfcrm-chief-of-staff"');
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  next();
};

export async function handleChiefOfStaffRequest(body: unknown, principal?: ChiefViewer) {
  const parsed = rpc.safeParse(body);
  if (!parsed.success) return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } };
  const request = parsed.data;
  const id = request.id ?? null;
  const result = (value: unknown) => ({ jsonrpc: "2.0", id, result: value });
  const error = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
  if (request.id === undefined) return null;
  if (request.method === "initialize") return result({
    protocolVersion: protocol, capabilities: { tools: { listChanged: false } },
    serverInfo: { name: "wfcrm-chief-of-staff", version: "1.2.0" },
    instructions: CHIEF_INSTRUCTIONS,
  });
  if (request.method === "ping") return result({});
  if (request.method === "tools/list") {
    if (principal) return result({ tools: chiefToolsForRole(principal.role as "admin" | "team_member" | "finance") });
    return result({ tools: [...CHIEF_TOOLS, ...CHIEF_LOOKUP_TOOLS, ...CHIEF_WRITE_TOOLS, ...chiefActionToolsForRole("team_member"), ...(await canUseChiefFeedback() ? CHIEF_FEEDBACK_TOOLS : [])] });
  }
  if (request.method !== "tools/call") return error(-32601, "Method not found");
  // MCP clients can attach request metadata (e.g. _meta.progressToken).
  // Ignore envelope extensions, not keys in the actual tool arguments.
  const params = z.object({ name: z.string(), arguments: z.unknown().optional() }).strip().safeParse(request.params);
  if (!params.success || (!Object.hasOwn(chiefOfStaffSchemas, params.data.name) &&
    !Object.hasOwn(chiefWriteSchemas, params.data.name) && !Object.hasOwn(chiefFeedbackSchemas, params.data.name) &&
    !Object.hasOwn(chiefDataConversionSchemas, params.data.name) && !Object.hasOwn(chiefLookupSchemas, params.data.name) &&
    !Object.hasOwn(chiefActionSchemas, params.data.name) && !Object.hasOwn(chiefReconciliationSchemas, params.data.name))) {
    return error(-32602, "Unknown tool or invalid parameters");
  }
  if (principal && !chiefToolAllowedForRole(principal.role as "admin" | "team_member" | "finance", params.data.name)) {
    return error(-32602, "Unknown tool or invalid parameters");
  }
  if (Object.hasOwn(chiefFeedbackSchemas, params.data.name)) {
    const name = params.data.name as ChiefFeedbackName;
    const args = chiefFeedbackSchemas[name].safeParse(params.data.arguments ?? {});
    if (!args.success) return error(-32602, "Tool arguments failed validation");
    try {
      const data = principal
        ? await callChiefFeedback(name, args.data, principal)
        : await callChiefFeedback(name, args.data);
      return result({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
    } catch (err) {
      return result({ isError: true, content: [{ type: "text", text:
        err instanceof ActivityMutationError ? err.message : name === "update_feedback"
          ? "Write could not be confirmed. Check CRM history before retrying."
          : "Feedback access failed. Confirm your CRM account has active administrator access.",
      }] });
    }
  }
  if (Object.hasOwn(chiefActionSchemas, params.data.name)) {
    const name = params.data.name as ChiefActionName;
    // The legacy shared-token endpoint lists only the everyday actions.
    if (!principal && !chiefActionToolsForRole("team_member").some((tool) => tool.name === name)) {
      return error(-32602, "Unknown tool or invalid parameters");
    }
    const envelope = z.object({ requestId: z.string().trim().min(1).max(100).optional() }).passthrough()
      .safeParse(params.data.arguments ?? {});
    if (!envelope.success) return error(-32602, "Tool arguments failed validation");
    const { requestId: _requestId, ...toolArguments } = envelope.data;
    const args = chiefActionSchemas[name].safeParse(toolArguments);
    if (!args.success) return error(-32602, "Tool arguments failed validation");
    try {
      const data = await callChiefAction(name, args.data as Record<string, unknown>, principal ?? await resolveViewer());
      return result({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
    } catch (err) {
      if (err instanceof ActivityMutationError) {
        const detail = { error: err.errorCode ?? "refused", status: err.status, message: err.message, ...err.details };
        return result({ isError: true, structuredContent: detail, content: [{ type: "text", text:
          err.details ? `${err.message} ${JSON.stringify(err.details)}` : err.message }] });
      }
      return result({ isError: true, content: [{ type: "text", text:
        "The action could not be confirmed. Check the record and its history in the CRM before retrying." }] });
    }
  }
  if (Object.hasOwn(chiefLookupSchemas, params.data.name)) {
    const name = params.data.name as ChiefLookupName;
    const args = chiefLookupSchemas[name].safeParse(params.data.arguments ?? {});
    if (!args.success) return error(-32602, "Tool arguments failed validation");
    try {
      const data = await callChiefLookup(name, args.data, principal ?? await resolveViewer()) as Record<string, unknown>;
      return result({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
    } catch (err) {
      return result({ isError: true, content: [{ type: "text", text:
        err instanceof ActivityMutationError ? err.message
          : "Read failed. Confirm your CRM account is active and can access this connector. No CRM data was changed.",
      }] });
    }
  }
  if (Object.hasOwn(chiefReconciliationSchemas, params.data.name)) {
    // Per-person sign-in only: the shared-token endpoint never acts as a
    // reconciliation user.
    if (!principal) return error(-32602, "Unknown tool or invalid parameters");
    const name = params.data.name as ChiefReconciliationName;
    const args = chiefReconciliationSchemas[name].safeParse(params.data.arguments ?? {});
    if (!args.success) {
      return error(-32602, `Tool arguments failed validation: ${args.error.issues.map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`).join("; ").slice(0, 500)}`);
    }
    try {
      const data = await callChiefReconciliation(name, args.data, principal);
      return result({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
    } catch (err) {
      return result({ isError: true, content: [{ type: "text", text:
        err instanceof ActivityMutationError ? err.message
          : name === "apply_reconciliation_fixes" || name === "undo_reconciliation_fixes" || name === "close_qbo_todo"
            ? "Write could not be confirmed. Check the group's history before retrying."
            : "Reconciliation read failed. No CRM data was changed.",
      }] });
    }
  }
  if (Object.hasOwn(chiefDataConversionSchemas, params.data.name)) {
    const name = params.data.name as ChiefDataConversionName;
    const args = chiefDataConversionSchemas[name].safeParse(params.data.arguments ?? {});
    if (!args.success) return error(-32602, "Tool arguments failed validation");
    try {
      const data = await callChiefDataConversion(name, args.data, principal);
      return result({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
    } catch {
      return result({ isError: true, content: [{ type: "text", text: "Data conversion access failed. Confirm your CRM account has active administrator access." }] });
    }
  }
  if (Object.hasOwn(chiefWriteSchemas, params.data.name)) {
    const name = params.data.name as ChiefWriteName;
    // requestId is the connector's retry key, advertised on every write tool;
    // validate it separately so the strict field schemas stay unchanged.
    const envelope = z.object({ requestId: z.string().trim().min(1).max(100).optional() }).passthrough()
      .safeParse(params.data.arguments ?? {});
    if (!envelope.success) return error(-32602, "Tool arguments failed validation");
    const { requestId, ...toolArguments } = envelope.data;
    const args = chiefWriteSchemas[name].safeParse(toolArguments);
    if (!args.success) return error(-32602, "Tool arguments failed validation");
    const writeArgs = requestId ? { ...args.data, requestId } : args.data;
    try {
      const data = principal
        ? await writeChiefOfStaffTool(name, writeArgs, principal)
        : await writeChiefOfStaffTool(name, writeArgs);
      return result({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
    } catch (err) {
      if (err instanceof ActivityMutationError) {
        // Keep the app's error code and details (e.g. the existing record on a
        // duplicate, or the totals on an unbalanced pledge plan).
        const detail = { error: err.errorCode ?? "refused", status: err.status, message: err.message, ...err.details };
        return result({ isError: true, structuredContent: detail, content: [{ type: "text", text:
          err.details ? `${err.message} ${JSON.stringify(err.details)}` : err.message,
        }] });
      }
      return result({ isError: true, content: [{ type: "text", text:
        "Write could not be confirmed. Check CRM history before retrying.",
      }] });
    }
  }
  const name = params.data.name as ChiefToolName;
  const args = chiefOfStaffSchemas[name].safeParse(
    params.data.arguments === undefined ? {} : params.data.arguments,
  );
  if (!args.success) return error(-32602, "Tool arguments failed validation");
  const contextArgs = args.data as { personId?: string; organizationId?: string; email?: string; name?: string };
  const readArgs = !principal && name === "get_person_context" &&
    !contextArgs.personId && !contextArgs.organizationId && !contextArgs.email && !contextArgs.name
    ? { ...args.data, email: "matthew.kramer@wildflowerschools.org" } as ChiefArgs
    : args.data as ChiefArgs;
  try {
    const data = principal
      ? await readChiefOfStaffTool(name, readArgs, principal)
      : await readChiefOfStaffTool(name, readArgs);
    return result({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
  } catch {
    // Do not log bearer headers, SQL, provider errors, or returned CRM content.
    return result({ isError: true, content: [{ type: "text", text:
      "Read failed. Confirm your CRM account is active and can access this connector. No CRM data was changed.",
    }] });
  }
}

const router: IRouter = Router();
const oauthConfigured = () => !!(
  process.env.MCP_RESOURCE_URL?.trim() &&
  process.env.CLERK_PUBLISHABLE_KEY?.trim() &&
  process.env.CLERK_SECRET_KEY?.trim()
);
const oauthUnavailable: RequestHandler = (_req, res) => {
  res.status(503).json({ error: "crm_mcp_oauth_not_configured" });
};
const resolveOauthPrincipal: RequestHandler = async (req, res, next) => {
  const auth = (req as Request & { auth?: unknown }).auth as Parameters<typeof isClerkAuthInfo>[0];
  if (!isClerkAuthInfo(auth)) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  try {
    const principal = await resolveChiefMcpPrincipal(auth.extra.userId);
    (req as Request & { chiefMcpPrincipal?: ChiefViewer }).chiefMcpPrincipal = principal;
    next();
  } catch (error) {
    const status = error instanceof ActivityMutationError ? error.status : 503;
    res.status(status).json({ error: status === 403 ? "crm_account_forbidden" : "crm_account_unavailable" });
  }
};
const oauthRateLimit = rateLimit({
  windowMs: 15 * 60_000,
  limit: 300,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: (req) => (req as Request & { chiefMcpPrincipal?: ChiefViewer }).chiefMcpPrincipal?.id ?? "unresolved-oauth",
});
const invoke = async (req: Request, res: Parameters<RequestHandler>[1]) => {
  const response = await handleChiefOfStaffRequest(
    req.body,
    (req as Request & { chiefMcpPrincipal?: ChiefViewer }).chiefMcpPrincipal,
  );
  res.setHeader("MCP-Protocol-Version", protocol);
  res.setHeader("Cache-Control", "no-store");
  if (response === null) { res.status(202).end(); return; }
  res.json(response);
};
router.all(CRM_MCP_PATH, (req, res, next) => {
  if (!oauthConfigured()) return oauthUnavailable(req, res, next);
  return mcpAuth({
    resourceUrl: process.env.MCP_RESOURCE_URL!.trim(),
    discoverable: false,
  })(req, res, next);
}, resolveOauthPrincipal, oauthRateLimit, async (req, res) => {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res.status(405).json({ error: "method_not_allowed" });
    return;
  }
  await invoke(req, res);
});
router.post(CHIEF_MCP_PATH, chiefAuthentication, rateLimit({
  windowMs: 15 * 60_000, limit: 300, standardHeaders: "draft-7", legacyHeaders: false,
  // All authenticated requests act as the same principal. Do not trust
  // proxy-forwarded client IPs or change the application's trust-proxy policy.
  keyGenerator: () => "chief-of-staff",
}), async (req, res) => {
  // Legacy endpoint: remove after Matt has moved existing Claude connections.
  await invoke(req, res);
});
router.all(CHIEF_MCP_PATH, chiefAuthentication, (_req, res) => {
  res.setHeader("Allow", "POST");
  res.status(405).json({ error: "method_not_allowed" });
});
export const chiefOfStaffMcpMetadataRouter: IRouter = Router();
chiefOfStaffMcpMetadataRouter.all(CRM_MCP_METADATA_PATH, (req, res, next) => {
  if (!oauthConfigured()) return oauthUnavailable(req, res, next);
  return protectedResourceMetadataHandler({ resourceUrl: process.env.MCP_RESOURCE_URL!.trim() })(req, res);
});
chiefOfStaffMcpMetadataRouter.all(CRM_MCP_AUTHORIZATION_METADATA_PATH, (req, res, next) => {
  if (!oauthConfigured()) return oauthUnavailable(req, res, next);
  return authorizationServerMetadataHandler()(req, res);
});
export default router;
