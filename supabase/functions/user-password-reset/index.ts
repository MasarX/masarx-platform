import { createClient } from "npm:@supabase/supabase-js@2.119.0";
import { fetchSupabase, extractToken, logStructured, parseRequestBody, readEnv, resolveCorrelationId, resolveTraceContext, withEdgeResponseContext } from "./_shared/mod.mjs";
import { AUTHENTICATED_BROWSER_CORS_HEADERS, resolveCorsPolicy } from "./_shared/cors.mjs";
import {
  AUTH_CALLBACK_PATH,
  hasCompleteCallbackSurfaceConfig,
  resolveAuthCallbackUrl,
} from "./_shared/auth-callback-origin.ts";

type JsonRecord = Record<string, unknown>;

// Forces a password reset: force_password_reset_v1 checks the operator and ends the person's sessions, then this
// function sends the recovery email and records whether Auth accepted it.
const SUPABASE_URL = readEnv("EDGE_SUPABASE_URL", ["SUPABASE_URL", "API_URL"]);
const SUPABASE_ANON_KEY = readEnv("EDGE_SUPABASE_ANON_KEY", ["SUPABASE_ANON_KEY"]);
const SERVICE_KEY = readEnv("EDGE_SUPABASE_SERVICE_ROLE_KEY", [
  "SUPABASE_SERVICE_ROLE_KEY",
  "SERVICE_ROLE_KEY",
]) || readEnv("EDGE_SUPABASE_SECRET_KEY", ["SUPABASE_SECRET_KEY"]);

const CALLBACK_ORIGIN_CONFIG = {
  consoleV2Origin: readEnv("CONSOLE_V2_ORIGIN"),
  consoleV2AllowedOrigins: readEnv("CONSOLE_V2_ALLOWED_ORIGINS"),
  portalOrigin: readEnv("PORTAL_ORIGIN"),
  portalAllowedOrigins: readEnv("PORTAL_ALLOWED_ORIGINS"),
};
const CALLBACK_PATH = AUTH_CALLBACK_PATH;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const asString = (value: unknown): string => typeof value === "string" ? value.trim() : "";
const isJwtLike = (value: string): boolean => value.split(".").length === 3;
const passwordResetRedirectUrl = (accessScopeType: unknown, callerRedirectTo?: unknown): string =>
  resolveAuthCallbackUrl({
    accessScopeType,
    callerRedirectTo,
    config: CALLBACK_ORIGIN_CONFIG,
    callbackPath: CALLBACK_PATH,
  });

const newClient = (key: string, bearer: string | null) =>
  createClient(SUPABASE_URL, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    db: { schema: "api" },
    global: {
      fetch: fetchSupabase,
      headers: {
        apikey: key,
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        "x-client-info": "console-v2-user-password-reset",
      },
    },
  });

const refusal = (code: string | undefined): [number, string] => {
  if (code === "PT429") return [429, "password_reset_rate_limited"];
  if (code === "PT401") return [401, "session_revoked"];
  if (code === "22023") return [409, "active_user_required"];
  return [403, "password_reset_forbidden"];
};

Deno.serve((typeof withEdgeResponseContext === "function" ? withEdgeResponseContext : (handler => handler))(async (req: Request): Promise<Response> => {
  const correlationId = resolveCorrelationId(req);
  const trace = resolveTraceContext(req, correlationId);
  const corsPolicy = resolveCorsPolicy(req, {
    hostedAllowedOrigins: readEnv("API_GATEWAY_CORS_ALLOW_ORIGINS"),
    localAllowedOrigins: readEnv("PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS"),
    allowedMethods: ["POST", "OPTIONS"],
    allowedHeaders: AUTHENTICATED_BROWSER_CORS_HEADERS,
  });
  const cors: Record<string, string> = {
    ...corsPolicy.headers,
    "x-correlation-id": correlationId,
    ...(trace.traceparent ? { traceparent: trace.traceparent } : {}),
    ...(trace.tracestate ? { tracestate: trace.tracestate } : {}),
  };
  const json = (status: number, body: JsonRecord) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...cors, "content-type": "application/json", "cache-control": "no-store" },
    });
  const failure = (status: number, code: string) => json(status, { ok: false, error: { code } });

  if (corsPolicy.isCorsRequest && !corsPolicy.allowed) {
    if (corsPolicy.reason === "method_not_allowed" && req.method !== "OPTIONS") return failure(405, "method_not_allowed");
    return failure(403, "origin_not_allowed");
  }
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return failure(405, "method_not_allowed");

  const token = extractToken(req, {
    prefer: "authorization",
    allowWebhookHeader: false,
    allowQueryParam: false,
  });
  if (!token) return failure(401, "missing_authorization");

  let payload: JsonRecord;
  try {
    payload = (await parseRequestBody(req, { maxBytes: 16 * 1024 })).json as JsonRecord;
  } catch (error) {
    if ((error as { status?: number })?.status === 413) return failure(413, "payload_too_large");
    return failure(400, "invalid_json");
  }

  const targetUserId = asString(payload?.target_user_id);
  const reason = asString(payload?.reason);
  const callerRedirectTo = asString(payload?.redirect_to);
  if (!UUID.test(targetUserId)) return failure(400, "target_user_id_required");
  if (!reason) return failure(400, "reason_required");
  // Fail closed up front when either callback surface is missing or malformed so sessions are never revoked without a valid recovery redirect.
  if (!hasCompleteCallbackSurfaceConfig(CALLBACK_ORIGIN_CONFIG)) {
    return failure(503, "password_reset_configuration_unavailable");
  }
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !SERVICE_KEY) return failure(500, "server_misconfigured");

  // The operator's own token decides. Nothing below runs with the service key before this passes.
  const { data: requested, error: requestError } = await newClient(SUPABASE_ANON_KEY, token).rpc(
    "force_password_reset_v1",
    { p_args: { target_user_id: targetUserId, reason } },
  );
  if (requestError) return failure(...refusal(requestError.code));
  const request = (requested ?? {}) as JsonRecord;
  const intentId = asString(request.password_reset_intent_id);
  const email = asString(request.email);
  const targetAccessScopeType = asString(request.access_scope_type).toLowerCase();
  if (!intentId || !email) return failure(502, "password_reset_not_recorded");

  const service = newClient(SERVICE_KEY, isJwtLike(SERVICE_KEY) ? SERVICE_KEY : null);
  // Where a password reset link lands is pinned by target user scope and server allowlists;
  // caller overrides are ignored unless they match the target surface's allowlist.
  const redirectTo = passwordResetRedirectUrl(targetAccessScopeType, callerRedirectTo);
  if (!redirectTo) {
    const { error: completeError } = await service.rpc("complete_password_reset_v1", {
      p_intent_id: intentId,
      p_email_sent: false,
      p_error_code: "password_reset_configuration_unavailable",
    });
    if (completeError) {
      logStructured("error", "user_password_reset_not_recorded", {
        service: "user-password-reset",
        correlation_id: correlationId,
        trace_id: trace.trace_id,
        span_id: trace.span_id,
        password_reset_intent_id: intentId,
        target_user_id: targetUserId,
        error_code: completeError.code,
      });
    }
    return failure(503, "password_reset_configuration_unavailable");
  }
  let errorCode: string | null = null;
  try {
    const { error } = await service.auth.resetPasswordForEmail(email, { redirectTo });
    if (error) errorCode = error.code || `auth_${error.status ?? "error"}`;
  } catch {
    errorCode = "auth_unavailable";
  }

  const { error: completeError } = await service.rpc("complete_password_reset_v1", {
    p_intent_id: intentId,
    p_email_sent: errorCode === null,
    p_error_code: errorCode,
  });
  if (completeError) {
    logStructured("error", "user_password_reset_not_recorded", {
      service: "user-password-reset",
      correlation_id: correlationId,
      trace_id: trace.trace_id,
      span_id: trace.span_id,
      password_reset_intent_id: intentId,
      target_user_id: targetUserId,
      error_code: completeError.code,
    });
    return failure(502, "password_reset_not_recorded");
  }

  return json(200, {
    ok: true,
    target_user_id: targetUserId,
    password_reset_intent_id: intentId,
    email,
    email_sent: errorCode === null,
    error_code: errorCode,
    sessions_ended: request.sessions_ended ?? 0,
    correlation_id: request.correlation_id,
  });
}));
