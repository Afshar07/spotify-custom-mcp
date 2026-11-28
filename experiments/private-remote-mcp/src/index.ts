import { DurableObject } from "cloudflare:workers";
import { AuthorizationError, CimdFetchError, OAuthProvider, insufficientScope } from "@cloudflare/workers-oauth-provider";
import type { OAuthHelpers, OAuthResourceContext } from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";

interface IEnv {
  MCP_ORIGIN: string;
  OWNER_KEY?: string;
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  TEST_VALUE: DurableObjectNamespace<TestValue>;
  VERSION_METADATA: WorkerVersionMetadata;
}

const owner = "owner";
const scope = "mcp:use";
const version = "0.1.0";
const sha256 = (value: string) => createHash("sha256").update(value).digest();
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

// A singleton SQLite-backed object gives immediate read-after-write across locations.
export class TestValue extends DurableObject {
  async read(): Promise<string | null> {
    return await this.ctx.storage.get<string>("value") ?? null;
  }

  async write(value: string): Promise<void> {
    await this.ctx.storage.put("value", value);
  }
}

async function authorize(request: Request, env: IEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const key = env.OWNER_KEY;
  if (!isOwnerKey(key)) return new Response("Owner sign-in is unavailable.", { status: 503 });

  try {
    if (request.method === "GET") {
      const auth = await oauth.parseAuthRequest(request);
      if (auth.codeChallengeMethod !== "S256") {
        return new Response("S256 PKCE is required.", { status: 400 });
      }
      const details = await oauth.describeConsent(auth);
      const { headers, handle } = await oauth.beginConsent(auth);
      headers.set("Content-Type", "text/html; charset=utf-8");
      return new Response(`<!doctype html>
<html lang="en"><meta charset="utf-8"><title>Authorize Private MCP POC</title>
<h1>Authorize Private MCP POC</h1>
<p>Client: <strong>${escapeHtml(details.clientName)}</strong>.
${details.clientDomain ? `Client domain: <strong>${escapeHtml(details.clientDomain)}</strong>.` : "The client's name is self-reported."}</p>
<p>Return to: <strong>${escapeHtml(details.redirectHost)}</strong>.
${details.redirectIsLoopback ? "This is an app on your computer." : ""}</p>
<p>Approval grants read and test-write access (${scope}) and allows the client to refresh access (offline_access).
Continue only if you just started connecting this client and recognize the destination.</p>
<form method="post" action="/authorize">
  <input type="hidden" name="handle" value="${escapeHtml(handle)}">
  <label>Owner key <input type="password" name="key" autocomplete="off" maxlength="64"></label>
  <button name="decision" value="approve">Approve</button>
  <button name="decision" value="deny">Deny</button>
</form></html>`, { headers });
    }

    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
    if (request.headers.get("Origin") !== env.MCP_ORIGIN) {
      return new Response("Approval must be submitted from the Worker’s authorization page. Restart the connection from your client.", { status: 403 });
    }
    if (request.headers.get("Content-Type")?.split(";")[0] !== "application/x-www-form-urlencoded") {
      return new Response(null, { status: 415 });
    }
    const length = Number(request.headers.get("Content-Length"));
    if (!Number.isInteger(length) || length < 1 || length > 4096) return new Response(null, { status: 400 });
    const form = new URLSearchParams(await request.text());
    const handle = form.get("handle") ?? "";
    if (form.get("decision") === "deny") {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    if (form.get("decision") !== "approve" || !timingSafeEqual(sha256(form.get("key") ?? ""), sha256(key))) {
      return new Response("Owner key rejected. Go back or restart the connection to try again.", { status: 403 });
    }
    const approved = await oauth.approveConsent(request, handle, { scope: [scope, "offline_access"] });
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: owner,
      metadata: {},
      scope: approved.request.scope,
      // Changing the owner key invalidates all previously issued grants at the MCP boundary.
      props: sha256(key).toString("hex"),
    });
    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo && request.method === "GET") {
      return Response.redirect(error.redirectTo, 302);
    }
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      return new Response("OAuth request invalid or expired. Restart the connection.", { status: 400 });
    }
    throw error;
  }
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function isOwnerKey(key: string | undefined): key is string {
  return key !== undefined && /^[0-9a-f]{64}$/.test(key);
}

async function handleMcp(request: Request, env: IEnv, ctx: ExecutionContext): Promise<Response> {
  if (new URL(request.url).pathname !== "/mcp") return new Response(null, { status: 404 });
  const key = env.OWNER_KEY;
  const auth = (ctx as OAuthResourceContext<unknown>).auth;
  if (!isOwnerKey(key) || auth?.userId !== owner || ctx.props !== sha256(key).toString("hex")) {
    const metadata = `${env.MCP_ORIGIN}/.well-known/oauth-protected-resource/mcp`;
    return new Response(null, {
      status: 401,
      headers: { "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${metadata}"` },
    });
  }
  if (!auth.scope.includes(scope)) return insufficientScope(auth, [scope]);
  // No server-initiated events or sessions: POST replies are JSON, not an SSE stream.
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }

  const server = new McpServer({ name: "private-remote-mcp", version });
  const storage = () => env.TEST_VALUE.getByName(owner);
  const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  server.registerTool("get_server_info", {
    description: "Read server version, deployment metadata, and the current persisted test value.",
    inputSchema: {},
    annotations: readOnly,
  }, async () => textResult(JSON.stringify({
    version,
    timestamp: new Date().toISOString(),
    deployment: env.VERSION_METADATA ?? null,
    testValue: await storage().read(),
  })));
  server.registerTool("echo_message", {
    description: "Return the supplied message unchanged.",
    inputSchema: { message: z.string().max(1024) },
    annotations: readOnly,
  }, async ({ message }) => textResult(message));
  server.registerTool("set_test_value", {
    description: "Replace the single persisted test value. Only send harmless, non-sensitive text.",
    inputSchema: { value: z.string().max(256) },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ value }) => {
    await storage().write(value);
    return textResult(JSON.stringify({ value }));
  });

  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.origin !== env.MCP_ORIGIN) return new Response(null, { status: 404 });
    const origin = request.headers.get("Origin");
    if (url.pathname === "/mcp" && origin !== null && origin !== env.MCP_ORIGIN) {
      return new Response(null, { status: 403 });
    }

    const provider = new OAuthProvider<IEnv>({
      apiRoute: "/mcp",
      apiHandler: { fetch: handleMcp },
      defaultHandler: {
        fetch: (req, bindings) => new URL(req.url).pathname === "/authorize"
          ? authorize(req, bindings)
          : new Response(null, { status: 404 }),
      },
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: [scope, "offline_access"],
      requiredScopes: [scope],
      resourceMetadata: {
        resource: `${env.MCP_ORIGIN}/mcp`,
        authorization_servers: [env.MCP_ORIGIN],
        resource_name: "Private MCP POC",
      },
      accessTokenTTL: 3600,
      refreshTokenTTL: 30 * 24 * 3600,
    });
    const response = await provider.fetch(request, env, ctx);
    const privateResponse = new Response(response.body, response);
    privateResponse.headers.set("Cache-Control", "no-store");
    // `no-referrer` makes Chromium send Origin: null on a form navigation.
    // The consent document needs the real Origin without disclosing its query string.
    const isConsentPage = url.pathname === "/authorize" && request.method === "GET" &&
      response.headers.get("Content-Type")?.startsWith("text/html");
    privateResponse.headers.set("Referrer-Policy", isConsentPage ? "strict-origin" : "no-referrer");
    return privateResponse;
  },
} satisfies ExportedHandler<IEnv>;
