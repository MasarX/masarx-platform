export type WebHealthService = "console" | "portal";

function isValidSupabaseOrigin(raw: string | undefined): boolean {
  const value = String(raw ?? "").trim();
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

export function isWebSurfaceReady(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const anonKey = String(env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "").trim();
  return (
    isValidSupabaseOrigin(env.NEXT_PUBLIC_SUPABASE_URL) && anonKey.length > 0
  );
}

export function buildWebHealthResponse(
  service: WebHealthService,
  method: "GET" | "HEAD" = "GET",
  env: Record<string, string | undefined> = process.env,
): Response {
  const ready = isWebSurfaceReady(env);
  return new Response(
    method === "HEAD" ? null : JSON.stringify({ ok: ready, service }),
    {
      status: ready ? 200 : 503,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}
