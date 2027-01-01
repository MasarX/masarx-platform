import { healthResponse } from "../../supabase/functions/_shared/healthz";

export function buildWebHealthResponse(
  service: "console" | "portal",
  request: Request,
  // Literal reads allow Next.js to inline the public settings at build time.
  env = {
    NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  },
) {
  return healthResponse(service, request, {
    origin: env.NEXT_PUBLIC_SUPABASE_URL,
    key: env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    queues: process.env.HEALTHZ_QUEUE_URL,
    cron: process.env.HEALTHZ_CRON_URL,
  });
}
