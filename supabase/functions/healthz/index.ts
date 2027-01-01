import { healthResponse } from "./_shared/healthz.ts";
import { markEdgeResponsePassThrough, withEdgeResponseContext } from "./_shared/mod.mjs";

Deno.serve(withEdgeResponseContext(async (request: Request) => {
  const response = await healthResponse("edge", request, {
    origin: Deno.env.get("SUPABASE_URL"),
    key: Deno.env.get("SUPABASE_ANON_KEY"),
    queues: Deno.env.get("HEALTHZ_QUEUE_URL"),
    cron: Deno.env.get("HEALTHZ_CRON_URL"),
  });
  // Only the locally redacted healthz.v1 payload keeps its shape on readiness failures.
  return response.status === 200 || response.status === 503
    ? markEdgeResponsePassThrough(response) : response;
}));
