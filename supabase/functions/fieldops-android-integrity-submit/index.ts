import { readEnv, withEdgeResponseContext } from "./_shared/mod.mjs";
import { handleAndroidIntegrityIngress, integrityFetch, integrityReply } from "./_shared/android-integrity-request.mjs";

const url = readEnv("EDGE_SUPABASE_URL", ["SUPABASE_URL", "API_URL"]);
const anonKey = readEnv("EDGE_SUPABASE_ANON_KEY", ["SUPABASE_ANON_KEY"]);
const serviceKey = readEnv("EDGE_SUPABASE_SECRET_KEY", ["SUPABASE_SECRET_KEY"]) ||
  readEnv("EDGE_SUPABASE_SERVICE_ROLE_KEY", ["SUPABASE_SERVICE_ROLE_KEY", "SERVICE_ROLE_KEY"]);

Deno.serve((typeof withEdgeResponseContext === "function" ? withEdgeResponseContext : (handler => handler))((req: Request) => handleAndroidIntegrityIngress(req, async (token: string) => {
  if (!url || !anonKey || !serviceKey) throw new Error("Android integrity service unavailable");
  const headers = { apikey: anonKey, Authorization: `Bearer ${token}` };
  const [user, session] = await Promise.all([
    integrityFetch(`${url}/auth/v1/user`, { headers }),
    // The database refuses a session that ended, needs a second factor or may only view. Every FieldOps account may ask this.
    integrityFetch(`${url}/rest/v1/rpc/auth_get_active_role_v1`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json", "Content-Profile": "api" },
      body: "{}",
    }),
  ]);
  if ([user, session].some(({ status }) => status === 401 || status === 403)) return null;
  if (!user.ok || !session.ok) throw new Error("Session lookup unavailable");
  return (await user.json()).id;
}, async (body: Record<string, unknown>) => {
  const response = await integrityFetch(`${url}/functions/v1/fieldops-android-integrity-verify`, {
    method: "POST",
    headers: { apikey: serviceKey, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }, 32_000);
  if (response.ok && (await response.json()).verified === true) return integrityReply(200);
  if (response.status === 429) return integrityReply(429, "verification_rate_limited");
  if (response.status === 403) return integrityReply(403, "verification_refused");
  return integrityReply(503, "verification_unavailable");
})));
