/**
 * OAuth discovery documents for the CRM's Claude connector when Clerk runs
 * behind this app's own Frontend API proxy (/api/__clerk).
 *
 * In production the Clerk instance's own Frontend API host (for example
 * clerk.wfcrm.replit.app) has no DNS record: the web app reaches Clerk only
 * through the proxy. Pointing Claude at that host makes sign-in fail before it
 * starts ("couldn't find the sign-in configuration"). So in proxy mode the
 * authorization server is the proxy address itself (https://<app>/api/__clerk),
 * the issuer Clerk uses behind a proxy, and this app serves Clerk's metadata
 * at that issuer's RFC 8414 address with every Clerk address on the proxy.
 * The issuer must match both that address and the `iss` Clerk returns, or
 * Claude refuses the sign-in.
 */

export const CLERK_FAPI = "https://frontend-api.clerk.dev";
export const CLERK_PROXY_PATH = "/api/__clerk";

/** Same rule as clerkProxyMiddleware: the proxy runs in production with a secret key. */
export function clerkProxyActive(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === "production" && !!env.CLERK_SECRET_KEY?.trim();
}

/** The Frontend API origin a Clerk publishable key names, e.g. https://clerk.example.com. */
export function frontendApiOrigin(publishableKey: string): string | undefined {
  const match = /^pk_(?:test|live)_(.+)$/.exec(publishableKey.trim());
  if (!match) return undefined;
  let decoded: string;
  try {
    decoded = Buffer.from(match[1], "base64").toString("utf8");
  } catch {
    return undefined;
  }
  const host = decoded.replace(/\$$/, "");
  if (!host || /[\s/]/.test(host)) return undefined;
  return `https://${host}`;
}

/** The proxy address, used as the authorization server's issuer. */
export function proxyIssuer(resourceUrl: string): string {
  return `${new URL(resourceUrl).origin}${CLERK_PROXY_PATH}`;
}

/** RFC 8414 metadata address for the proxy issuer (well-known inserted before the path). */
export const PROXY_ISSUER_METADATA_PATH = `/.well-known/oauth-authorization-server${CLERK_PROXY_PATH}`;

/** RFC 9728 metadata naming the Clerk proxy as the authorization server. */
export function proxiedProtectedResourceMetadata(resourceUrl: string) {
  return {
    resource: resourceUrl,
    authorization_servers: [proxyIssuer(resourceUrl)],
    bearer_methods_supported: ["header"],
  };
}

/**
 * Clerk's RFC 8414 metadata with its issuer set to the proxy address and every
 * URL on the Clerk Frontend API host moved onto the proxy path.
 */
export function rewriteAuthorizationServerMetadata(
  metadata: Record<string, unknown>,
  { appOrigin, clerkOrigins }: { appOrigin: string; clerkOrigins: string[] },
): Record<string, unknown> {
  const proxyBase = `${appOrigin}${CLERK_PROXY_PATH}`;
  const origins = clerkOrigins.filter(Boolean).map((o) => o.replace(/\/$/, ""));
  const move = (value: unknown): unknown => {
    if (typeof value === "string") {
      if (value.startsWith(proxyBase)) return value;
      for (const origin of origins) {
        if (value === origin || value.startsWith(`${origin}/`)) return `${proxyBase}${value.slice(origin.length)}`;
      }
      return value;
    }
    if (Array.isArray(value)) return value.map(move);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, move(v)]));
    }
    return value;
  };
  const moved = move(metadata) as Record<string, unknown>;
  return { ...moved, issuer: proxyBase };
}

/**
 * Fetches Clerk's authorization server metadata the way the proxy middleware
 * forwards browser requests, then rewrites it for this app's origin.
 */
export async function fetchProxiedAuthorizationServerMetadata({
  resourceUrl,
  publishableKey,
  secretKey,
  fetchImpl = fetch,
}: {
  resourceUrl: string;
  publishableKey: string;
  secretKey: string;
  fetchImpl?: typeof fetch;
}): Promise<Record<string, unknown>> {
  const appOrigin = new URL(resourceUrl).origin;
  const response = await fetchImpl(`${CLERK_FAPI}/.well-known/oauth-authorization-server`, {
    headers: {
      accept: "application/json",
      "Clerk-Proxy-Url": `${appOrigin}${CLERK_PROXY_PATH}`,
      "Clerk-Secret-Key": secretKey,
    },
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`Clerk metadata request failed with status ${response.status}`);
  const metadata = (await response.json()) as Record<string, unknown>;
  const issuer = typeof metadata.issuer === "string" ? metadata.issuer : undefined;
  const clerkOrigins = [frontendApiOrigin(publishableKey), issuer ? new URL(issuer).origin : undefined]
    .filter((o): o is string => !!o && o !== appOrigin);
  return rewriteAuthorizationServerMetadata(metadata, { appOrigin, clerkOrigins });
}
