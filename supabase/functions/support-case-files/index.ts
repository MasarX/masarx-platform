// Adds one file to a support case and sends it as a message.
// The database decides twice as the signed-in caller (may this person add this file, and where; then send it), and
// this function stores the bytes in between with the service key, so no browser gets write access to storage.
import { createClient } from "npm:@supabase/supabase-js@2.119.0";
import { fetchSupabase, canonicalStorageKey, extractToken, readEnv, withEdgeResponseContext } from "../_shared/mod.mjs";
import { AUTHENTICATED_BROWSER_CORS_HEADERS, resolveCorsPolicy, withCorsJson } from "../_shared/cors.mjs";

type RecordValue = Record<string, unknown>;
const URL_BASE = readEnv("EDGE_SUPABASE_URL", ["SUPABASE_URL", "API_URL"]);
const ANON_KEY = readEnv("EDGE_SUPABASE_ANON_KEY", ["SUPABASE_ANON_KEY"]);
const SERVICE_KEY = readEnv("EDGE_SUPABASE_SERVICE_ROLE_KEY", ["SUPABASE_SERVICE_ROLE_KEY", "SERVICE_ROLE_KEY"]);
const BUCKET = "fieldops-evidence";
// The bucket holds the real limit, which the database checks. This bounds what is read into memory first.
const MAX_REQUEST_BYTES = 11 * 1024 * 1024;
// What the database may answer, with the HTTP status for each. Anything else is not passed on.
const REFUSALS: Record<string, number> = {
  support_file_forbidden: 403,
  support_file_invalid: 400,
  support_file_name_invalid: 400,
  support_file_type_not_allowed: 415,
  support_file_too_large: 413,
  support_file_limit_reached: 409,
  support_file_case_closed: 409,
  support_file_storage_unavailable: 503,
  support_file_not_stored: 409,
  idempotency_key_conflict: 409,
};

const record = (value: unknown): RecordValue | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : null;
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";

/** The type the bytes show, whatever the browser or the file name says. */
const contentType = (bytes: Uint8Array): string | null => {
  const starts = (...values: number[]) => values.every((value, index) => bytes[index] === value);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x25, 0x50, 0x44, 0x46, 0x2d)) return "application/pdf";
  return null;
};

async function readBounded(req: Request): Promise<Uint8Array | null> {
  const reader = req.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > MAX_REQUEST_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(part.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

Deno.serve((typeof withEdgeResponseContext === "function" ? withEdgeResponseContext : (handler => handler))(async (req: Request): Promise<Response> => {
  const cors = resolveCorsPolicy(req, {
    hostedAllowedOrigins: readEnv("API_GATEWAY_CORS_ALLOW_ORIGINS"),
    localAllowedOrigins: readEnv("PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS"),
    allowedMethods: ["POST", "OPTIONS"],
    allowedHeaders: AUTHENTICATED_BROWSER_CORS_HEADERS,
  });
  const fail = (status: number, code: string) => withCorsJson(status, { ok: false, error: { code, message: code } }, cors.headers);
  if (cors.isCorsRequest && !cors.allowed) {
    if (cors.reason === "method_not_allowed" && req.method !== "OPTIONS") return fail(405, "method_not_allowed");
    return fail(403, "origin_not_allowed");
  }
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors.headers });
  if (req.method !== "POST") return fail(405, "method_not_allowed");
  const token = extractToken(req, { prefer: "authorization", allowWebhookHeader: false, allowQueryParam: false });
  if (!token) return fail(401, "missing_authorization");
  if (!URL_BASE || !ANON_KEY || !SERVICE_KEY) return fail(503, "server_misconfigured");
  const type = req.headers.get("content-type") ?? "";
  if (!type.toLowerCase().startsWith("multipart/form-data")) return fail(415, "unsupported_content_type");

  let form: FormData;
  try {
    const body = await readBounded(req);
    if (!body) return fail(413, "support_file_too_large");
    form = await new Response(body, { headers: { "content-type": type } }).formData();
  } catch {
    return fail(400, "support_file_invalid");
  }
  const file = form.get("file");
  if (!file || typeof file === "string") return fail(400, "support_file_invalid");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const mime = contentType(bytes);
  if (!mime) return fail(415, "support_file_type_not_allowed");
  const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((value) => value.toString(16).padStart(2, "0")).join("");
  const args = {
    support_case_id: text(form.get("support_case_id")),
    idempotency_key: text(form.get("idempotency_key")),
    body: text(form.get("body")),
    internal: text(form.get("internal")) === "true",
    file_name: file.name,
    mime_type: mime,
    size_bytes: bytes.byteLength,
    sha256,
  };

  const options = { auth: { persistSession: false, autoRefreshToken: false }, db: { schema: "api" } };
  const user = createClient(URL_BASE, ANON_KEY, { ...options, global: { fetch: fetchSupabase, headers: { Authorization: `Bearer ${token}` } } });
  const refuse = (error: { code?: string; message?: string }) => {
    const code = text(error.message);
    if (REFUSALS[code]) return fail(REFUSALS[code], code);
    // A sign-in or capability refusal has its own words; an expired session is told apart so the app can sign in again.
    if (error.code === "42501" || error.code === "PT403") return fail(403, "support_file_forbidden");
    if (error.code === "PT401" || text(error.code).startsWith("PGRST3")) return fail(401, "session_expired");
    return fail(502, "support_file_failed");
  };

  try {
    const { data, error } = await user.rpc("support_case_file_slot_v1", { p_args: args });
    if (error) return refuse(error);
    const slot = record(data);
    const key = canonicalStorageKey(slot?.storage_key, slot?.organization_id, { write: true });
    if (!slot || slot.storage_bucket !== BUCKET || !key) return fail(502, "support_file_failed");
    if (text(slot.support_message_id)) {
      return withCorsJson(200, { ok: true, replayed: true, support_message_id: slot.support_message_id }, cors.headers);
    }

    const storage = createClient(URL_BASE, SERVICE_KEY, { ...options, global: { fetch: fetchSupabase } }).storage.from(BUCKET);
    const stored = await storage.upload(key, new Blob([bytes], { type: mime }), { contentType: mime, upsert: false });
    // The place is made from the checksum, so what is already there is this same file from an earlier try.
    const duplicate = stored.error && ["409", "Duplicate"].some((value) =>
      [String((stored.error as { statusCode?: unknown }).statusCode), stored.error.name, String((stored.error as { error?: unknown }).error)].includes(value));
    if (stored.error && !duplicate) return fail(502, "support_file_failed");

    const sent = await user.rpc("support_case_file_send_v1", { p_args: args });
    if (sent.error) {
      // A database code proves nothing was written; only then is the file stored by this very request taken away.
      if (!stored.error && /^[0-9A-Z]{5}$/.test(text(sent.error.code))) await storage.remove([key]);
      return refuse(sent.error);
    }
    const result = record(sent.data);
    if (result?.ok !== true) return fail(502, "support_file_failed");
    return withCorsJson(200, { ok: true, replayed: result.replayed === true, support_message_id: result.support_message_id }, cors.headers);
  } catch {
    return fail(502, "support_file_failed");
  }
}));
