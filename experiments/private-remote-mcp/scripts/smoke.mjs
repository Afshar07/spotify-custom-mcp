import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const url = new URL(process.env.MCP_URL ?? "http://127.0.0.1:8787/mcp");
const ownerKey = process.env.OWNER_KEY;
assert(ownerKey, "Set OWNER_KEY locally (e.g. node --env-file=.dev.vars scripts/smoke.mjs).");

const request = (input, init) => fetch(input, {
  ...init,
  headers: new Headers({
    ...Object.fromEntries(new Headers(init?.headers)),
    // Keep independent test requests off an already-used HTTP/1.1 connection.
    connection: "close",
  }),
  signal: AbortSignal.any([AbortSignal.timeout(12_000), ...(init?.signal ? [init.signal] : [])]),
});
const accept = "application/json, text/event-stream";
const anonymous = await request(url, { headers: { accept } });
assert.equal(anonymous.status, 401);
const challenge = anonymous.headers.get("www-authenticate");
assert.match(challenge, /^Bearer /i);
const discoveryUrl = challenge.match(/resource_metadata="([^"]+)"/)?.[1];
assert.equal(new URL(discoveryUrl).origin, url.origin);
const resource = await (await request(discoveryUrl)).json();
assert.equal(resource.resource, url.href);
assert.deepEqual(resource.authorization_servers, [url.origin]);
const issuer = await (await request(`${url.origin}/.well-known/oauth-authorization-server`)).json();
assert.equal(issuer.issuer, url.origin);
assert.equal(issuer.client_id_metadata_document_supported, true);
assert(issuer.code_challenge_methods_supported.includes("S256"));
assert(issuer.scopes_supported.includes("offline_access"));
for (const endpoint of [issuer.registration_endpoint, issuer.authorization_endpoint, issuer.token_endpoint]) {
  assert.equal(new URL(endpoint).origin, url.origin);
}
const unauthorizedPost = (authorization) => request(url, {
  method: "POST",
  headers: { accept, "content-type": "application/json", ...(authorization && { authorization }) },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
});
assert.equal((await unauthorizedPost()).status, 401);
assert.equal((await unauthorizedPost("Bearer invalid")).status, 401);
assert.equal((await request(url, { headers: { origin: "https://untrusted.invalid" } })).status, 403);

const redirectUri = "http://127.0.0.1:54737/callback";
const registration = await request(issuer.registration_endpoint, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    client_name: "POC smoke test",
    redirect_uris: [redirectUri],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  }),
});
assert.equal(registration.status, 201);
const { client_id: clientId } = await registration.json();
const verifier = randomBytes(32).toString("base64url");
const state = randomBytes(24).toString("base64url");
const authUrl = new URL(issuer.authorization_endpoint);
authUrl.search = new URLSearchParams({
  client_id: clientId, redirect_uri: redirectUri, response_type: "code", state,
  code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  scope: "mcp:use offline_access", resource: url.href,
});
const consent = await request(authUrl, { redirect: "manual" });
assert.equal(consent.status, 200);
const handle = (await consent.text()).match(/name="handle" value="([^"]+)"/)?.[1];
const cookie = consent.headers.get("set-cookie")?.split(";")[0];
assert(handle && cookie);
assert.match(consent.headers.get("content-security-policy"), /frame-ancestors 'none'/);
assert.equal(consent.headers.get("referrer-policy"), "strict-origin");
const approve = (key, { origin = url.origin, browserCookie = cookie } = {}) => request(issuer.authorization_endpoint, {
  method: "POST",
  headers: { origin, cookie: browserCookie },
  body: new URLSearchParams({ handle, key, decision: "approve" }),
  redirect: "manual",
});
assert.equal((await approve("wrong")).status, 403);
assert.equal((await approve(ownerKey, { origin: "https://untrusted.invalid" })).status, 403);
assert.equal((await approve(ownerKey, { origin: "null" })).status, 403);
assert.equal((await approve(ownerKey, { browserCookie: "" })).status, 400);
const approval = await approve(ownerKey);
assert.equal(approval.status, 302);
const callback = new URL(approval.headers.get("location"));
assert.equal(callback.origin + callback.pathname, redirectUri);
assert.equal(callback.searchParams.get("state"), state);
assert.equal(callback.searchParams.get("iss"), issuer.issuer);
const code = callback.searchParams.get("code");
assert(code);
assert.equal((await approve(ownerKey)).status, 400);

const exchange = (params) => request(issuer.token_endpoint, {
  method: "POST",
  body: new URLSearchParams({ client_id: clientId, ...params }),
});
const grant = { grant_type: "authorization_code", code, redirect_uri: redirectUri, resource: url.href };
assert.equal((await exchange({ ...grant, code_verifier: `${verifier}x` })).status, 400);
const tokenResponse = await exchange({ ...grant, code_verifier: verifier });
assert.equal(tokenResponse.status, 200);
const tokens = await tokenResponse.json();
assert(tokens.access_token && tokens.refresh_token);
const refreshResponse = await exchange({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, resource: url.href });
assert.equal(refreshResponse.status, 200);
const refreshed = await refreshResponse.json();
assert(refreshed.access_token && refreshed.refresh_token);
assert.notEqual(refreshed.refresh_token, tokens.refresh_token);
assert.equal((await request(url, {
  headers: { accept, Authorization: `Bearer ${refreshed.access_token}` },
})).status, 405);
console.log("PASS: unauthorized requests, discovery, owner consent, cookie/Origin/replay checks, PKCE, token refresh");

async function connect(accessToken) {
  const client = new Client({ name: "private-mcp-smoke", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(url, {
    fetch: async (input, init) => {
      const method = typeof init?.body === "string" ? JSON.parse(init.body).method : init?.method;
      if (process.env.MCP_TRACE) console.error("MCP request:", method);
      const response = await request(input, init);
      if (process.env.MCP_TRACE) console.error("MCP response:", method, response.status);
      return response;
    },
    requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
  }));
  return client;
}

const payload = (result) => {
  assert(!result.isError);
  assert.equal(result.content[0]?.type, "text");
  return result.content[0].text;
};
const value = `poc-smoke-${randomBytes(6).toString("hex")}`;
const first = await connect(refreshed.access_token);
try {
  assert.match(first.getServerVersion()?.version, /^\d+\.\d+\.\d+$/);
  const { tools } = await first.listTools();
  assert.deepEqual(tools.map(tool => [tool.name, tool.annotations?.readOnlyHint]).sort(), [
    ["echo_message", true], ["get_server_info", true], ["set_test_value", false],
  ]);
  const echo = await first.callTool({ name: "echo_message", arguments: { message: "Hello 🧪" } });
  assert.equal(payload(echo), "Hello 🧪");
  const invalid = await first.callTool({ name: "set_test_value", arguments: { value: "x".repeat(257) } });
  assert.equal(invalid.isError, true);
  const write = await first.callTool({ name: "set_test_value", arguments: { value } });
  assert.deepEqual(JSON.parse(payload(write)), { value });
} finally {
  await first.close();
}
const second = await connect(refreshed.access_token);
try {
  const info = JSON.parse(payload(await second.callTool({ name: "get_server_info" })));
  assert.equal(info.version, second.getServerVersion()?.version);
  assert(Number.isFinite(Date.parse(info.timestamp)));
  assert.equal(info.testValue, value);
  if (url.protocol === "https:") assert(info.deployment?.id);
} finally {
  await second.close();
}
console.log("PASS: Streamable HTTP initialization, discovery, read, validated mutation, persistence on a new connection");

// The provider also revokes the grant on code replay, so run this last.
assert.equal((await exchange({ ...grant, code_verifier: verifier })).status, 400);
console.log("PASS: OAuth authorization code cannot be redeemed twice");
