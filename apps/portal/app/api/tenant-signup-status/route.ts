import { createServerReachableFetch, getVerifiedAccessToken } from "@masarx/auth/server";
import { getPublicConfig } from "@masarx/config";
import { z } from "zod";

const receipt = z.strictObject({
  action: z.literal("status"),
  request_id: z.uuid(),
  token: z.string().length(73).refine(value => value.split(".").every(part => z.uuid().safeParse(part).success)),
});

function cors(request: Request) {
  const origin = request.headers.get("origin");
  if (!origin || origin !== (process.env.NEXT_PUBLIC_LANDING_ORIGIN || process.env.LANDING_SITE_URL) || !URL.canParse(origin)) return null;
  const url = new URL(origin);
  if (url.origin !== origin || !(url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) return null;
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "POST",
    "Access-Control-Allow-Headers": "content-type",
    "Cache-Control": "no-store",
    Vary: "Origin",
  };
}

export function OPTIONS(request: Request) {
  const headers = cors(request);
  return headers ? new Response(null, { status: 204, headers }) : new Response(null, { status: 403 });
}

// Keep the Portal session server-side. Only the configured Landing origin can request this projection.
export async function POST(request: Request) {
  const headers = cors(request);
  if (!headers) return new Response(null, { status: 403 });
  const fail = (status: number) => new Response(null, { status, headers });
  const length = Number(request.headers.get("content-length"));
  if (request.headers.get("content-type") !== "application/json" || !(length > 0 && length <= 512)) return fail(400);
  const parsed = receipt.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return fail(400);
  try {
    const { accessToken, user, error } = await getVerifiedAccessToken();
    if (error || !accessToken || !user?.email_confirmed_at || user.is_anonymous) return fail(401);
    const { supabaseUrl, supabaseAnonKey } = getPublicConfig();
    const serverFetch = createServerReachableFetch(supabaseUrl) ?? fetch;
    const response = await serverFetch(new URL("/functions/v1/tenant-signup-intake", supabaseUrl), {
      method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(8000),
      headers: { "Content-Type": "application/json", Origin: headers["Access-Control-Allow-Origin"],
        apikey: supabaseAnonKey, Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify(parsed.data),
    });
    const data = await response.json();
    if (response.status === 403 && data?.error?.code === "invalid_receipt") {
      return Response.json({ ok: false, error: { code: "invalid_receipt" } }, { status: 403, headers });
    }
    if (!response.ok || data?.ok !== true || data.request_id !== parsed.data.request_id ||
        !["pending", "approved", "rejected"].includes(data.status)) return fail(response.status === 429 ? 429 : 503);
    return Response.json({ ok: true, status: data.status, request_id: parsed.data.request_id }, { headers });
  } catch {
    return fail(503);
  }
}
