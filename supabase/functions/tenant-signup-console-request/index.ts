import { createClient } from "npm:@supabase/supabase-js@2.119.0";
import { fetchSupabase, extractToken, parseRequestBody, readEnv, withEdgeResponseContext } from "./_shared/mod.mjs";
import { AUTHENTICATED_BROWSER_CORS_HEADERS, resolveCorsPolicy } from "./_shared/cors.mjs";
import { asString, type JsonRecord } from "./_shared/tenant_signup.ts";

const SUPABASE_URL = readEnv("EDGE_SUPABASE_URL", ["SUPABASE_URL", "API_URL"]);
const SUPABASE_ANON_KEY = readEnv("EDGE_SUPABASE_ANON_KEY", ["SUPABASE_ANON_KEY"]);

const resolveRequestCors = (req: Request) => resolveCorsPolicy(req, {
  hostedAllowedOrigins: readEnv("API_GATEWAY_CORS_ALLOW_ORIGINS"),
  localAllowedOrigins: readEnv("PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS"),
  allowedMethods: ["POST", "OPTIONS"],
  allowedHeaders: AUTHENTICATED_BROWSER_CORS_HEADERS,
});

const json = (status: number, body: JsonRecord, headers: Record<string, string>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "content-type": "application/json" },
  });

const createUserClient = (token: string) => {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    throw new Error("missing_supabase_public_configuration");
  }
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    db: { schema: "api" },
    global: {
      fetch: fetchSupabase,
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: SUPABASE_ANON_KEY,
        "x-client-info": "console-v2-tenant-signup-console-request",
      },
    },
    accessToken: async () => token,
  });
};

Deno.serve((typeof withEdgeResponseContext === "function" ? withEdgeResponseContext : (handler => handler))(async (req: Request): Promise<Response> => {
  const corsPolicy = resolveRequestCors(req);
  const cors = corsPolicy.headers;
  if (corsPolicy.isCorsRequest && !corsPolicy.allowed) {
    if (corsPolicy.reason === "method_not_allowed" && req.method !== "OPTIONS") {
      return json(405, { ok: false, error: { code: "method_not_allowed" } }, cors);
    }
    return json(403, { ok: false, error: { code: "origin_not_allowed" } }, cors);
  }
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") {
    return json(405, { ok: false, error: { code: "method_not_allowed" } }, cors);
  }

  const token = extractToken(req, {
    prefer: "authorization",
    allowWebhookHeader: false,
    allowQueryParam: false,
  });
  if (!token) {
    return json(401, { ok: false, error: { code: "missing_authorization" } }, cors);
  }

  let payload: JsonRecord;
  try {
    payload = (await parseRequestBody(req, { maxBytes: 16 * 1024 })).json as JsonRecord;
  } catch (error) {
    if ((error as { status?: number })?.status === 413) {
      return json(413, { ok: false, error: { code: "payload_too_large" } }, cors);
    }
    return json(400, { ok: false, error: { code: "invalid_json" } }, cors);
  }

  const email = asString(payload.email).toLowerCase();
  const fullName = asString(payload.full_name);
  const organizationName = asString(payload.organization_name);
  const organizationSlug = asString(payload.organization_slug);
  const websiteUrl = asString(payload.website_url);
  const phone = asString(payload.phone);
  const notes = asString(payload.notes);
  const locale = asString(payload.locale);

  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return json(400, { ok: false, error: { code: "invalid_email" } }, cors);
  }
  if (!fullName) {
    return json(400, { ok: false, error: { code: "full_name_required" } }, cors);
  }
  if (!organizationName) {
    return json(400, { ok: false, error: { code: "organization_required" } }, cors);
  }

  let userClient;
  try {
    userClient = createUserClient(token);
  } catch {
    return json(500, { ok: false, error: { code: "server_misconfigured" } }, cors);
  }

  // The caller's own session: the database checks the reviewer, limits each reviewer whatever address they
  // enter, and records that no public challenge was solved.
  const { data, error } = await userClient.rpc("tenant_signup_request_create_reviewer_v1", {
    p_input: {
      email,
      full_name: fullName,
      organization_name: organizationName,
      organization_slug: organizationSlug || null,
      website_url: websiteUrl || null,
      phone: phone || null,
      notes: notes || null,
      locale: locale || null,
      marketing: payload.marketing && typeof payload.marketing === "object" && !Array.isArray(payload.marketing)
        ? payload.marketing
        : {},
    },
  });
  if (error) {
    return error.code === "42501"
      ? json(403, { ok: false, error: { code: "tenant_signup_console_request_forbidden" } }, cors)
      : json(500, { ok: false, error: { code: "rpc_failed" } }, cors);
  }

  const result = data && typeof data === "object" ? data as JsonRecord : {};
  const errorObj = result.error && typeof result.error === "object" ? result.error as JsonRecord : {};
  if (result.ok === false) {
    const code = asString(errorObj.code) || "tenant_signup_request_failed";
    const status = code === "rate_limited" ? 429 : code === "domain_not_allowed" || code === "domain_blocked" ? 403 : 400;
    return json(status, result, cors);
  }

  return json(200, { ok: true, result }, cors);
}));
