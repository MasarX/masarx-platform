import { readEnv, withEdgeResponseContext } from "./_shared/mod.mjs";
import { createExportWorker } from "./worker.mjs";

Deno.serve(withEdgeResponseContext(createExportWorker({
  supabaseUrl: readEnv("EDGE_SUPABASE_URL", ["SUPABASE_URL", "API_URL"]),
  serviceKey: readEnv("EDGE_SUPABASE_SERVICE_ROLE_KEY", ["SUPABASE_SERVICE_ROLE_KEY", "SERVICE_ROLE_KEY"]),
  callerJwt: readEnv("API_CALLER_DB_JWT"),
})));
