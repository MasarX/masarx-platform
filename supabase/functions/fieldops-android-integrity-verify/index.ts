import { readEnv, withEdgeResponseContext } from "./_shared/mod.mjs";
import {
  integrityFetch, integrityReply, matchesIntegrityServiceKey, readIntegrityRequest,
} from "./_shared/android-integrity-request.mjs";
import { decodeGoogleIntegrityToken, verifyAndroidIntegrity } from "./verify.mjs";

const url = readEnv("EDGE_SUPABASE_URL", ["SUPABASE_URL", "API_URL"]);
const serviceKey = readEnv("EDGE_SUPABASE_SECRET_KEY", ["SUPABASE_SECRET_KEY"]) ||
  readEnv("EDGE_SUPABASE_SERVICE_ROLE_KEY", ["SUPABASE_SERVICE_ROLE_KEY", "SERVICE_ROLE_KEY"]);

async function rpc(name: string, input: Record<string, unknown>) {
  if (!url) throw new Error("Android integrity service unavailable");
  const response = await integrityFetch(`${url}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      apikey: serviceKey,
      ...(!serviceKey.startsWith("sb_secret_") ? { Authorization: `Bearer ${serviceKey}` } : {}),
      "Content-Type": "application/json",
      "Content-Profile": "api",
    },
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error("Android integrity database request failed");
  return response.json();
}

Deno.serve((typeof withEdgeResponseContext === "function" ? withEdgeResponseContext : (handler => handler))(async (req: Request) => {
  if (req.method !== "POST") return integrityReply(405, "method_not_allowed");
  if (!matchesIntegrityServiceKey(req, serviceKey)) return integrityReply(401, "authentication_required");
  const body = await readIntegrityRequest(req);
  if (!body?.user_id) return integrityReply(400, "invalid_request");
  const status = await verifyAndroidIntegrity(body, rpc, (pkg: string, token: string) =>
    decodeGoogleIntegrityToken(pkg, token, Deno.env.get("FIELDOPS_PLAY_INTEGRITY_CREDENTIALS"), integrityFetch));
  if (status === 200) return integrityReply(200);
  if (status === 403) return integrityReply(403, "verification_refused");
  if (status === 429) return integrityReply(429, "verification_rate_limited");
  return integrityReply(503, "verification_unavailable");
}));
