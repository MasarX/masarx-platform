export type WebHealthService = "console" | "portal";

export interface WebHealthEnv {
  NEXT_PUBLIC_SUPABASE_URL?: string;
  NEXT_PUBLIC_SUPABASE_ANON_KEY?: string;
}

function readPublicWebHealthEnv(): WebHealthEnv {
  // Literal process.env.NEXT_PUBLIC_* reads allow Next.js build-time inlining,
  // matching packages/config/src/index.ts.
  return {
    NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  };
}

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

export function isWebSurfaceReady(env?: WebHealthEnv): boolean {
  const resolved = env ?? readPublicWebHealthEnv();
  const anonKey = String(resolved.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "").trim();
  return (
    isValidSupabaseOrigin(resolved.NEXT_PUBLIC_SUPABASE_URL) &&
    anonKey.length > 0
  );
}

export function buildWebHealthResponse(
  service: WebHealthService,
  method: "GET" | "HEAD" = "GET",
  env?: WebHealthEnv,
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
