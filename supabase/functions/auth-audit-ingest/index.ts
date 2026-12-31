import { createClient } from "npm:@supabase/supabase-js@2.119.0";
import { createEdgeResponseContext, parseRequestBody, readEnv, withEdgeResponseContext } from "./_shared/mod.mjs";

type JsonRecord = Record<string, unknown>;

const SERVICE_NAME = "auth-audit-ingest";
const SUPABASE_URL = readEnv("EDGE_SUPABASE_URL", ["SUPABASE_URL", "API_URL"]);
const SERVICE_KEY = readEnv("EDGE_SUPABASE_SERVICE_ROLE_KEY", [
  "SUPABASE_SERVICE_ROLE_KEY",
  "SERVICE_ROLE_KEY",
]);
const INGEST_TOKEN = readEnv("AUTH_AUDIT_INGEST_TOKEN", ["WEBHOOK_DB_JWT"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const asRecord = (value: unknown): JsonRecord =>
  value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {};
const asText = (value: unknown): string => typeof value === "string" ? value.trim() : "";

const equalSecret = async (provided: string, expected: string): Promise<boolean> => {
  if (!provided || !expected) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(expected),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const left = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(provided)));
  const right = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(expected)));
  let mismatch = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i++) mismatch |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return mismatch === 0;
};

Deno.serve(withEdgeResponseContext(async (req: Request): Promise<Response> => {
  const edge = createEdgeResponseContext(req);
  if (req.method !== "POST") return edge.error(405, "method_not_allowed");
  const authorization = asText(req.headers.get("authorization"));
  const suppliedToken = authorization.replace(/^Bearer\s+/i, "").trim()
    || asText(req.headers.get("x-auth-audit-token"));
  if (!INGEST_TOKEN || !(await equalSecret(suppliedToken, INGEST_TOKEN))) {
    return edge.error(401, "invalid_authorization");
  }
  if (!SUPABASE_URL || !SERVICE_KEY) {
    return edge.error(503, "server_misconfigured");
  }

  let body: JsonRecord;
  try {
    body = asRecord((await parseRequestBody(req, { maxBytes: 128 * 1024 })).json);
  } catch (error) {
    return (error as { status?: number })?.status === 413
      ? edge.error(413, "payload_too_large")
      : edge.error(400, "invalid_json");
  }

  // Supabase Database Webhooks use record, while replay tools commonly pass the
  // row directly. GoTrue's payload remains the source of the normalized action.
  const row = asRecord(body.record ?? body.new ?? body);
  const payload = asRecord(row.payload);
  const event: JsonRecord = Object.keys(payload).length > 0
    ? { ...payload, auth_audit_id: asText(row.id) || undefined }
    : row;
  const action = asText(event.action ?? event.event ?? event.type);
  if (!action) return edge.error(422, "auth_action_required");

  const service = createClient(SUPABASE_URL, SERVICE_KEY, {
    db: { schema: "api" },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { "x-client-info": SERVICE_NAME } },
  });
  const result = await service.rpc("record_auth_audit_event_v1", {
    p_event: event,
    p_organization_id: UUID.test(asText(row.organization_id)) ? asText(row.organization_id) : null,
    p_actor_user_id: UUID.test(asText(event.actor_id ?? event.user_id)) ? asText(event.actor_id ?? event.user_id) : null,
    p_created_at: asText(row.created_at) || asText(event.created_at) || null,
    p_ip: asText(row.ip_address) || asText(event.ip_address) || null,
  });
  if (result.error) {
    const status = result.error.code === "42501" ? 409 : result.error.code === "22023" ? 422 : 503;
    return edge.error(status, "auth_audit_not_recorded");
  }
  return edge.json(200, { ok: true, audit_event_id: result.data ?? null });
}));
