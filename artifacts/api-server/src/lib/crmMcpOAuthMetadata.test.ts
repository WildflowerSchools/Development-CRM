import { describe, expect, it, vi } from "vitest";
import {
  clerkProxyActive,
  fetchProxiedAuthorizationServerMetadata,
  frontendApiOrigin,
  proxiedProtectedResourceMetadata,
  rewriteAuthorizationServerMetadata,
} from "./crmMcpOAuthMetadata";

const pk = `pk_live_${Buffer.from("clerk.crm.example.app$").toString("base64")}`;
const resourceUrl = "https://crm.example.app/api/integrations/crm/mcp";
const clerkMetadata = {
  issuer: "https://clerk.crm.example.app",
  authorization_endpoint: "https://clerk.crm.example.app/oauth/authorize",
  token_endpoint: "https://clerk.crm.example.app/oauth/token",
  registration_endpoint: "https://clerk.crm.example.app/oauth/register",
  jwks_uri: "https://clerk.crm.example.app/.well-known/jwks.json",
  response_types_supported: ["code"],
  code_challenge_methods_supported: ["S256"],
  service_documentation: "https://clerk.com/docs",
};

describe("CRM connector OAuth metadata behind the Clerk proxy", () => {
  it("decodes the Frontend API host from a publishable key", () => {
    expect(frontendApiOrigin(pk)).toBe("https://clerk.crm.example.app");
    expect(frontendApiOrigin("not-a-key")).toBeUndefined();
  });

  it("follows the proxy middleware's rule for when the proxy is on", () => {
    expect(clerkProxyActive({ NODE_ENV: "production", CLERK_SECRET_KEY: "sk" } as NodeJS.ProcessEnv)).toBe(true);
    expect(clerkProxyActive({ NODE_ENV: "development", CLERK_SECRET_KEY: "sk" } as NodeJS.ProcessEnv)).toBe(false);
    expect(clerkProxyActive({ NODE_ENV: "production" } as NodeJS.ProcessEnv)).toBe(false);
  });

  it("names the Clerk proxy as the authorization server", () => {
    expect(proxiedProtectedResourceMetadata(resourceUrl)).toEqual({
      resource: resourceUrl,
      authorization_servers: ["https://crm.example.app/api/__clerk"],
      bearer_methods_supported: ["header"],
    });
  });

  it("moves every Clerk address onto the proxy and uses the proxy as issuer", () => {
    const out = rewriteAuthorizationServerMetadata(clerkMetadata, {
      appOrigin: "https://crm.example.app",
      clerkOrigins: ["https://clerk.crm.example.app"],
    });
    expect(out.issuer).toBe("https://crm.example.app/api/__clerk");
    expect(out.authorization_endpoint).toBe("https://crm.example.app/api/__clerk/oauth/authorize");
    expect(out.token_endpoint).toBe("https://crm.example.app/api/__clerk/oauth/token");
    expect(out.registration_endpoint).toBe("https://crm.example.app/api/__clerk/oauth/register");
    expect(out.jwks_uri).toBe("https://crm.example.app/api/__clerk/.well-known/jwks.json");
    expect(out.service_documentation).toBe("https://clerk.com/docs");
    expect(out.response_types_supported).toEqual(["code"]);
  });

  it("fetches through the Frontend API with the proxy headers", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(clerkMetadata), { status: 200 }));
    const out = await fetchProxiedAuthorizationServerMetadata({
      resourceUrl, publishableKey: pk, secretKey: "sk_test_synthetic", fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://frontend-api.clerk.dev/.well-known/oauth-authorization-server");
    expect((init.headers as Record<string, string>)["Clerk-Proxy-Url"]).toBe("https://crm.example.app/api/__clerk");
    expect(out.registration_endpoint).toBe("https://crm.example.app/api/__clerk/oauth/register");
  });

  it("refuses to pass on a failed Clerk answer", async () => {
    const fetchImpl = vi.fn(async () => new Response("nope", { status: 404 }));
    await expect(fetchProxiedAuthorizationServerMetadata({
      resourceUrl, publishableKey: pk, secretKey: "sk", fetchImpl: fetchImpl as unknown as typeof fetch,
    })).rejects.toThrow(/404/);
  });
});
