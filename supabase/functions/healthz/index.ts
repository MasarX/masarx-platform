import { healthResponse } from "../_shared/healthz.ts";

Deno.serve((request) => healthResponse("edge", request, {
  origin: Deno.env.get("SUPABASE_URL"),
  key: Deno.env.get("SUPABASE_ANON_KEY"),
  queues: Deno.env.get("HEALTHZ_QUEUE_URL"),
  cron: Deno.env.get("HEALTHZ_CRON_URL"),
}));
