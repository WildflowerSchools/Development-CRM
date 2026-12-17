import { Router, type IRouter, type Request, type RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import {
  authorizationServerMetadataHandler,
  isClerkAuthInfo,
  mcpAuth,
  protectedResourceMetadataHandler,
} from "@clerk/mcp-tools/express";
import { CHIEF_INSTRUCTIONS, chiefOfStaffSchemas, type ChiefArgs, type ChiefToolName } from "../lib/chiefOfStaffSchemas";
import { readChiefOfStaffTool, type ChiefViewer } from "../lib/chiefOfStaffRead";
import { chiefWriteSchemas, writeChiefOfStaffTool, type ChiefWriteName } from "../lib/chiefOfStaffWrites";
import { ActivityMutationError } from "../lib/activityMutations";
import { chiefFeedbackSchemas, callChiefFeedback, type ChiefFeedbackName } from "../lib/chiefFeedback";
import { resolveChiefMcpPrincipal, type ChiefMcpRole } from "../lib/chiefOfStaffPrincipal";
import { chiefToolAllowedForRole, chiefToolsForRole } from "../lib/chiefOfStaffToolAccess";
import { callChiefDataConversion, chiefDataConversionSchemas, type ChiefDataConversionName } from "../lib/chiefDataConversions";
import { callChiefLookup, chiefLookupSchemas, type ChiefLookupName } from "../lib/chiefLookupReads";
import { callChiefAction, chiefActionSchemas, type ChiefActionName } from "../lib/chiefAppActions";
import { callChiefReconciliation, chiefReconciliationSchemas, type ChiefReconciliationName } from "../lib/chiefReconciliationTools";
import {
  clerkProxyActive,
  fetchProxiedAuthorizationServerMetadata,
  PROXY_ISSUER_METADATA_PATH,
  proxiedProtectedResourceMetadata,
} from "../lib/crmMcpOAuthMetadata";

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
/**
 * The retired shared-token address. It no longer reaches any CRM data: every
 * call is answered with a message telling the person to connect their own
 * CRM account at the per-person address.
 */
export const PERSONAL_SIGN_IN_REQUIRED =
  "This CRM connector address no longer works: the CRM connector now needs your own CRM sign-in. " +
  "Remove this connector and add the CRM connector at https://wfcrm.replit.app/api/integrations/crm/mcp, " +
  "then sign in with your own CRM account. Nothing in the CRM was read or changed.";

/** Every call runs as the signed-in CRM user, with that user's role. */
export async function handleChiefOfStaffRequest(body: unknown, principal: ChiefViewer) {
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
  if (request.method === "tools/list") return result({ tools: chiefToolsForRole(principal.role as ChiefMcpRole) });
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
  if (!chiefToolAllowedForRole(principal.role as ChiefMcpRole, params.data.name)) {
    return error(-32602, "Unknown tool or invalid parameters");
  }
  if (Object.hasOwn(chiefFeedbackSchemas, params.data.name)) {
    const name = params.data.name as ChiefFeedbackName;
    const args = chiefFeedbackSchemas[name].safeParse(params.data.arguments ?? {});
    if (!args.success) return error(-32602, "Tool arguments failed validation");
    try {
      const data = await callChiefFeedback(name, args.data, principal);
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
    const envelope = z.object({ requestId: z.string().trim().min(1).max(100).optional() }).passthrough()
      .safeParse(params.data.arguments ?? {});
    if (!envelope.success) return error(-32602, "Tool arguments failed validation");
    const { requestId: _requestId, ...toolArguments } = envelope.data;
    const args = chiefActionSchemas[name].safeParse(toolArguments);
    if (!args.success) return error(-32602, "Tool arguments failed validation");
    try {
      const data = await callChiefAction(name, args.data as Record<string, unknown>, principal);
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
      const data = await callChiefLookup(name, args.data, principal) as Record<string, unknown>;
      return result({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
    } catch (err) {
      return result({ isError: true, content: [{ type: "text", text:
        err instanceof ActivityMutationError ? err.message
          : "Read failed. Confirm your CRM account is active and can access this connector. No CRM data was changed.",
      }] });
    }
  }
  if (Object.hasOwn(chiefReconciliationSchemas, params.data.name)) {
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
      const data = await writeChiefOfStaffTool(name, writeArgs, principal);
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
  try {
    const data = await readChiefOfStaffTool(name, args.data as ChiefArgs, principal);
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
  const principal = (req as Request & { chiefMcpPrincipal?: ChiefViewer }).chiefMcpPrincipal;
  if (!principal) { res.status(401).json({ error: "unauthorized" }); return; }
  const response = await handleChiefOfStaffRequest(req.body, principal);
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
// The shared-token address is retired: it answers every MCP call with the
// sign-in message and never reaches CRM data, whatever header is sent.
router.all(CHIEF_MCP_PATH, (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res.status(405).json({ error: "method_not_allowed" });
    return;
  }
  const parsed = rpc.safeParse(req.body);
  const id = parsed.success ? parsed.data.id ?? null : null;
  if (parsed.success && parsed.data.id === undefined) { res.status(202).end(); return; }
  res.setHeader("MCP-Protocol-Version", protocol);
  if (parsed.success && parsed.data.method === "initialize") {
    res.json({ jsonrpc: "2.0", id, result: {
      protocolVersion: protocol, capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "wfcrm-chief-of-staff", version: "2.0.0" },
      instructions: PERSONAL_SIGN_IN_REQUIRED,
    } });
    return;
  }
  if (parsed.success && parsed.data.method === "tools/list") {
    res.json({ jsonrpc: "2.0", id, result: { tools: [] } });
    return;
  }
  if (parsed.success && parsed.data.method === "tools/call") {
    res.json({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: PERSONAL_SIGN_IN_REQUIRED }] } });
    return;
  }
  res.json({ jsonrpc: "2.0", id, error: { code: -32001, message: PERSONAL_SIGN_IN_REQUIRED } });
});
export const chiefOfStaffMcpMetadataRouter: IRouter = Router();
const metadataHeaders = (res: Parameters<RequestHandler>[1]) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Cache-Control", "public, max-age=300");
};
// With Clerk behind this app's /api/__clerk proxy (production), the Clerk
// Frontend API host has no DNS record, so this app names itself as the
// authorization server and serves Clerk's metadata moved onto the proxy.
chiefOfStaffMcpMetadataRouter.all(CRM_MCP_METADATA_PATH, (req, res, next) => {
  if (!oauthConfigured()) return oauthUnavailable(req, res, next);
  if (clerkProxyActive()) {
    metadataHeaders(res);
    if (req.method === "OPTIONS") { res.status(204).end(); return; }
    res.json(proxiedProtectedResourceMetadata(process.env.MCP_RESOURCE_URL!.trim()));
    return;
  }
  return protectedResourceMetadataHandler({ resourceUrl: process.env.MCP_RESOURCE_URL!.trim() })(req, res);
});
const proxiedAuthorizationMetadata: RequestHandler = async (req, res, next) => {
  if (!oauthConfigured()) { oauthUnavailable(req, res, next); return; }
  if (!clerkProxyActive()) { res.status(404).json({ error: "not_found" }); return; }
  metadataHeaders(res);
  if (req.method === "OPTIONS") { res.status(204).end(); return; }
  try {
    res.json(await fetchProxiedAuthorizationServerMetadata({
      resourceUrl: process.env.MCP_RESOURCE_URL!.trim(),
      publishableKey: process.env.CLERK_PUBLISHABLE_KEY!.trim(),
      secretKey: process.env.CLERK_SECRET_KEY!.trim(),
    }));
  } catch {
    res.setHeader("Cache-Control", "no-store");
    res.status(502).json({ error: "server_error" });
  }
};
// The proxy issuer's own RFC 8414 address (well-known inserted before /api/__clerk).
chiefOfStaffMcpMetadataRouter.all(PROXY_ISSUER_METADATA_PATH, proxiedAuthorizationMetadata);
chiefOfStaffMcpMetadataRouter.all(CRM_MCP_AUTHORIZATION_METADATA_PATH, async (req, res, next) => {
  if (!oauthConfigured()) return oauthUnavailable(req, res, next);
  if (clerkProxyActive()) {
    metadataHeaders(res);
    if (req.method === "OPTIONS") { res.status(204).end(); return; }
    try {
      res.json(await fetchProxiedAuthorizationServerMetadata({
        resourceUrl: process.env.MCP_RESOURCE_URL!.trim(),
        publishableKey: process.env.CLERK_PUBLISHABLE_KEY!.trim(),
        secretKey: process.env.CLERK_SECRET_KEY!.trim(),
      }));
    } catch {
      res.setHeader("Cache-Control", "no-store");
      res.status(502).json({ error: "server_error" });
    }
    return;
  }
  return authorizationServerMetadataHandler()(req, res);
});
export default router;
