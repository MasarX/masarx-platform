import { createClient } from "npm:@supabase/supabase-js@2.119.0";
import { fetchSupabase, extractToken, readEnv, withEdgeResponseContext } from "./_shared/mod.mjs";
import { AUTHENTICATED_BROWSER_CORS_HEADERS, resolveCorsPolicy } from "./_shared/cors.mjs";
import { executeBoundedEgress } from "../api-caller/egress.mjs";
import { createGuardedProxyFetch, resolveGuardedProxyConfiguration } from "../api-caller/proxy.mjs";

// OAuth for integration connections. The provider returns the browser to the Console callback
// page, which posts the state and code here with the user's own session. Provider errors, tokens
// and database messages never reach a response or a log.
type RecordValue = Record<string, unknown>;
type RpcClient = { rpc(name: string, args: RecordValue): PromiseLike<{ data: unknown; error: unknown }> };
type Action = "start" | "callback" | "refresh";
type Binding = {
  provider_key: string; authorization_url: string; token_url: string; client_id: string;
  scopes: string[]; redirect_uri: string; console_origin: string;
};

const URL_BASE = readEnv("EDGE_SUPABASE_URL", ["SUPABASE_URL", "API_URL"]);
const ANON_KEY = readEnv("EDGE_SUPABASE_ANON_KEY", ["SUPABASE_ANON_KEY"]);
const SERVICE_KEY = readEnv("EDGE_SUPABASE_SECRET_KEY", ["SUPABASE_SECRET_KEY", "EDGE_SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_SERVICE_ROLE_KEY", "SERVICE_ROLE_KEY"]);
const PROXY_KEYS = ["API_CALLER_GUARDED_EGRESS_PROXY_URL", "API_CALLER_GUARDED_EGRESS_PROXY_USERNAME", "API_CALLER_GUARDED_EGRESS_PROXY_PASSWORD"];
// Same rule as api-caller: only DEV without a proxy may reach a provider directly.
const DIRECT_EGRESS = Deno.env.get("EDGE_ENVIRONMENT") === "dev" && PROXY_KEYS.every((key) => Deno.env.get(key) === undefined);
const network = Deno as unknown as {
  resolveDns?: (host: string, type: string, options?: { signal?: AbortSignal }) => Promise<string[]>;
  createHttpClient?: (options: unknown) => unknown;
};
const PROXY = { url: readEnv(PROXY_KEYS[0]), username: readEnv(PROXY_KEYS[1]), password: readEnv(PROXY_KEYS[2]) };
const guardedFetch = createGuardedProxyFetch({
  ...PROXY,
  createHttpClient: network.createHttpClient,
  fetchImpl: fetch as (url: string, init: RequestInit & { client?: unknown }) => Promise<Response>,
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATE = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/i;
const VERIFIER = /^[A-Za-z0-9_-]{43}$/;
const HASH = /^[0-9a-f]{64}$/;
const CALLBACK = "/api/automation-marketplace/oauth/callback";
const BINDING_TEXT = ["provider_key", "authorization_url", "token_url", "client_id", "redirect_uri", "console_origin"] as const;
const encoder = new TextEncoder();
const record = (value: unknown): RecordValue => value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const randomToken = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
const digest = async (value: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
const hash = async (value: string) => [...await digest(value)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

function bindingFrom(value: unknown): Binding {
  const binding = record(value);
  for (const key of BINDING_TEXT) {
    if (typeof binding[key] !== "string" || !binding[key] || String(binding[key]).length > 2048) throw new Error();
  }
  if (!Array.isArray(binding.scopes) || binding.scopes.length > 50 || binding.scopes.some((scope) => typeof scope !== "string" || !/^[\x21\x23-\x5b\x5d-\x7e]{1,200}$/.test(scope))) throw new Error();
  const origin = new URL(String(binding.console_origin));
  if (origin.protocol !== "https:" || origin.origin !== binding.console_origin) throw new Error();
  for (const key of ["authorization_url", "token_url", "redirect_uri"]) {
    const url = new URL(String(binding[key]));
    if (url.protocol !== "https:" || url.username || url.password || url.hash || url.port && url.port !== "443") throw new Error();
  }
  // Console V2 is served from the origin root, so the approved callback is one exact address.
  if (binding.redirect_uri !== `${origin.origin}${CALLBACK}`) throw new Error();
  return binding as unknown as Binding;
}

async function readBody(req: Request) {
  const reader = req.body?.getReader();
  if (!reader) throw new Error();
  const decoder = new TextDecoder();
  let size = 0;
  let raw = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 8192) { await reader.cancel(); throw new Error(); }
    raw += decoder.decode(value, { stream: true });
  }
  return record(JSON.parse(raw + decoder.decode()));
}

function requestFrom(body: RecordValue): { action: Action; connectionId: string; state: string; code: string; denied: boolean } {
  const keys = Object.keys(body).sort().join();
  if (body.action === "start" || body.action === "refresh") {
    if (keys !== "action,connection_id" || typeof body.connection_id !== "string" || !UUID.test(body.connection_id)) throw new Error();
    return { action: body.action, connectionId: body.connection_id.toLowerCase(), state: "", code: "", denied: false };
  }
  if (body.action !== "callback" || typeof body.state !== "string") throw new Error();
  const connectionId = STATE.exec(body.state)?.[1] ?? "";
  if (!UUID.test(connectionId)) throw new Error();
  if (keys === "action,denied,state" && body.denied === true) return { action: "callback", connectionId, state: body.state, code: "", denied: true };
  if (keys !== "action,code,state" || typeof body.code !== "string" || !body.code || body.code.length > 4096) throw new Error();
  return { action: "callback", connectionId, state: body.state, code: body.code, denied: false };
}

function tokensFrom(value: unknown, refreshToken?: string) {
  const tokens = record(value);
  const valid = (token: unknown) => typeof token === "string" && token.length > 0 && token.length <= 16_384 && !/[\x00-\x20\x7f]/.test(token);
  if (!valid(tokens.access_token) || typeof tokens.token_type !== "string" || !/^Bearer$/i.test(tokens.token_type) ||
      !Number.isSafeInteger(tokens.expires_in) || Number(tokens.expires_in) <= 0 || Number(tokens.expires_in) > 31_536_000 ||
      tokens.refresh_token !== undefined && !valid(tokens.refresh_token)) throw new Error();
  const refresh = tokens.refresh_token || refreshToken;
  return {
    secret: { access_token: tokens.access_token, token_type: "Bearer", ...(refresh ? { refresh_token: refresh } : {}) },
    expiresAt: new Date(Date.now() + Number(tokens.expires_in) * 1000).toISOString(),
  };
}

class GrantEnded extends Error {}

async function requestTokens(endpoint: string, parameters: Record<string, string>) {
  const response = await executeBoundedEgress({
    url: endpoint, method: "POST", body: new URLSearchParams(parameters).toString(), timeoutMs: 10_000,
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    policy: {
      transportMode: "guarded_proxy", allowedMethods: ["POST"], domainAllowlist: [new URL(endpoint).hostname],
      followRedirects: false, maxRedirects: 0, maxResponseBytes: 65_536,
    },
    guardedFetch: DIRECT_EGRESS ? undefined : guardedFetch, resolveDns: network.resolveDns, allowDevDirectEgress: DIRECT_EGRESS,
  });
  const contentType = String(record(response.headers)["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (!/^application\/(?:json|[\w.+-]+\+json)$/.test(contentType)) throw new Error();
  // The one answer that proves a stored grant is over (RFC 6749, 5.2). Everything else may pass on the next try.
  if ([400, 401].includes(response.status) && record(response.body).error === "invalid_grant") throw new GrantEnded();
  if (response.status < 200 || response.status >= 300) throw new Error();
  return response.body;
}

async function rpc(client: RpcClient, name: string, args: RecordValue) {
  const { data, error } = await client.rpc(name, args);
  if (error) throw new Error();
  return record(data);
}

Deno.serve((typeof withEdgeResponseContext === "function" ? withEdgeResponseContext : (handler => handler))(async (req: Request): Promise<Response> => {
  const cors = resolveCorsPolicy(req, {
    hostedAllowedOrigins: readEnv("API_GATEWAY_CORS_ALLOW_ORIGINS"),
    localAllowedOrigins: readEnv("PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS"),
    allowedMethods: ["POST", "OPTIONS"],
    allowedHeaders: AUTHENTICATED_BROWSER_CORS_HEADERS,
  });
  const reply = (status: number, body: RecordValue) => new Response(JSON.stringify(body), {
    status, headers: { ...cors.headers, "content-type": "application/json", "cache-control": "no-store", "referrer-policy": "no-referrer" },
  });
  const fail = (status: number, code: string) => reply(status, { ok: false, error: { code } });
  if (cors.isCorsRequest && !cors.allowed) {
    if (cors.reason === "method_not_allowed" && req.method !== "OPTIONS") return fail(405, "method_not_allowed");
    return fail(403, "origin_not_allowed");
  }
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors.headers });
  if (req.method !== "POST") return fail(405, "method_not_allowed");
  if (!cors.isCorsRequest) return fail(403, "origin_mismatch");
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return fail(415, "json_required");
  let input: ReturnType<typeof requestFrom>;
  try { input = requestFrom(await readBody(req)); } catch { return fail(400, "invalid_oauth_request"); }
  const { action, connectionId, code, denied } = input;

  const token = extractToken(req, { prefer: "authorization", allowWebhookHeader: false, allowQueryParam: false });
  if (!token) return fail(401, "missing_authorization");
  // Check the whole setup before an attempt starts, so none is used up without reaching the provider.
  try {
    if (!URL_BASE || !ANON_KEY || !SERVICE_KEY) throw new Error();
    if (!DIRECT_EGRESS) resolveGuardedProxyConfiguration(PROXY);
  } catch { return fail(503, "oauth_not_configured"); }
  const user = createClient(URL_BASE, ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false }, db: { schema: "api" },
    global: { fetch: fetchSupabase, headers: { Authorization: `Bearer ${token}`, apikey: ANON_KEY } },
  });
  let userId = "";
  let sessionId = "";
  try {
    // Auth verifies the token before its session claim is read.
    const { data, error } = await user.auth.getUser(token);
    userId = String(data?.user?.id ?? "");
    const part = (token.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/");
    const claims = record(JSON.parse(atob(part.padEnd(Math.ceil(part.length / 4) * 4, "="))));
    sessionId = typeof claims.session_id === "string" ? claims.session_id : "";
    if (error || !UUID.test(userId) || claims.sub !== userId || !UUID.test(sessionId)) return fail(401, "unauthorized");
  } catch { return fail(401, "unauthorized"); }

  const member = user as unknown as RpcClient;
  let current: RecordValue;
  let binding: Binding;
  try {
    current = await rpc(member, "integration_connection_oauth_context_v1", { p_connection_id: connectionId });
    if (current.configured === false) return fail(503, "oauth_not_configured");
    if (current.connection_id !== connectionId || current.status === "revoked" || !Number.isSafeInteger(current.credential_generation) ||
        Number(current.credential_generation) < 0 || !HASH.test(String(current.binding_hash))) throw new Error();
    binding = bindingFrom(current.provider_binding);
    if (current.provider_key !== binding.provider_key) throw new Error();
  } catch { return fail(403, "connection_not_authorized"); }
  // The approved provider setup names the only Console allowed to run this flow.
  if (req.headers.get("origin") !== binding.console_origin) return fail(403, "origin_mismatch");

  let state = input.state;
  if (action !== "callback") {
    state = `${connectionId}.${randomToken()}`;
    const verifier = action === "start" ? randomToken() : null;
    try {
      const begun = await rpc(member, "integration_connection_oauth_begin_v1", {
        p_connection_id: connectionId, p_operation: action === "start" ? "authorize" : "refresh", p_state_hash: await hash(state),
        p_pkce_verifier: verifier, p_redirect_uri: binding.redirect_uri,
      });
      if (!UUID.test(String(begun.attempt_id)) || begun.binding_hash !== current.binding_hash || begun.credential_generation !== current.credential_generation) throw new Error();
    } catch { return fail(409, "oauth_attempt_unconfirmed"); }
    if (verifier) {
      const url = new URL(binding.authorization_url);
      const query = {
        response_type: "code", client_id: binding.client_id, redirect_uri: binding.redirect_uri, scope: binding.scopes.join(" "),
        state, code_challenge_method: "S256", code_challenge: base64url(await digest(verifier)),
      };
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
      return reply(200, { ok: true, authorization_url: url.toString() });
    }
  }

  const service = createClient(URL_BASE, SERVICE_KEY, {
    global: { fetch: fetchSupabase },
    auth: { persistSession: false, autoRefreshToken: false }, db: { schema: "api" },
  }) as unknown as RpcClient;
  let claim: RecordValue;
  try {
    claim = await rpc(service, "integration_connection_oauth_consume_v1", {
      p_state_hash: await hash(state), p_actor_user_id: userId, p_session_id: sessionId,
      p_connection_id: connectionId, p_operation: action === "callback" ? "authorize" : "refresh",
    });
    const claimed = bindingFrom(claim.provider_binding);
    if (!UUID.test(String(claim.attempt_id)) || !UUID.test(String(claim.claim_token)) || claim.connection_id !== connectionId ||
        claim.binding_hash !== current.binding_hash || claim.credential_generation !== current.credential_generation ||
        BINDING_TEXT.some((key) => claimed[key] !== binding[key]) || JSON.stringify(claimed.scopes) !== JSON.stringify(binding.scopes)) throw new Error();
  } catch { return fail(409, "oauth_attempt_unconfirmed"); }

  const finish = async (secret: RecordValue | null, expiresAt: string | null, reason: string | null) => {
    const status = secret ? "ready" : "reauth_required";
    const result = await rpc(service, "integration_connection_oauth_finish_v1", {
      p_attempt_id: claim.attempt_id, p_claim_token: claim.claim_token, p_secret_payload: secret,
      p_oauth_metadata: { refresh_status: status }, p_status: status, p_expires_at: expiresAt, p_status_reason: reason,
    });
    if (result.ok !== true) throw new Error();
    return result.connection_status;
  };
  // The attempt is claimed, so the exchange runs once and is never retried.
  let tokens: ReturnType<typeof tokensFrom> | null = null;
  let reason: string | null = null;
  let after: unknown;
  try {
    if (denied) throw new Error();
    const parameters: Record<string, string> = { client_id: binding.client_id };
    if (action === "callback") {
      if (typeof claim.pkce_verifier !== "string" || !VERIFIER.test(claim.pkce_verifier)) throw new Error();
      Object.assign(parameters, { grant_type: "authorization_code", code, code_verifier: claim.pkce_verifier, redirect_uri: binding.redirect_uri });
    } else {
      if (typeof claim.refresh_token !== "string" || !claim.refresh_token || claim.refresh_token.length > 16_384) throw new Error();
      Object.assign(parameters, { grant_type: "refresh_token", refresh_token: claim.refresh_token });
    }
    tokens = tokensFrom(await requestTokens(binding.token_url, parameters), action === "refresh" ? String(claim.refresh_token) : undefined);
  } catch (error) {
    reason = denied ? "authorization_denied" : action === "refresh" && error instanceof GrantEnded ? "invalid_grant" : "token_exchange_failed";
  }
  try {
    after = await finish(tokens?.secret ?? null, tokens?.expiresAt ?? null, reason);
  } catch { return fail(409, "oauth_completion_unconfirmed"); }
  return reply(200, {
    ok: Boolean(tokens), connection_id: connectionId,
    // "unchanged": the connection worked before and still does.
    status: !tokens ? after === "ready" ? "unchanged" : "reauth_required" : action === "refresh" ? "refreshed" : "connected",
  });
}));
