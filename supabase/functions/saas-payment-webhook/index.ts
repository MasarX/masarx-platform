import { readEnv, readRequestText, withEdgeResponseContext } from "./_shared/mod.mjs";
import { verifyWebhookSignature } from "./_shared/payment-adapter.ts";

type JsonRecord = Record<string, unknown>;
const SUPABASE_URL = readEnv("EDGE_SUPABASE_URL", ["SUPABASE_URL"]);
const SERVICE_KEY = readEnv("EDGE_SUPABASE_SECRET_KEY", ["SUPABASE_SERVICE_ROLE_KEY", "SERVICE_ROLE_KEY"]);
const MAX_BODY_BYTES = 1024 * 1024;
const RPC_TIMEOUT_MS = 10_000;

const headers = { "cache-control": "no-store" };
const fail = (status: number, code: string) =>
  Response.json({ ok: false, error: { code } }, { status, headers });

async function callRpc(name: string, args: JsonRecord): Promise<unknown> {
  if (!SUPABASE_URL || !SERVICE_KEY) throw new Error("server_misconfigured");
  const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: "POST",
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    headers: {
      "content-type": "application/json",
      apikey: SERVICE_KEY,
      authorization: `Bearer ${SERVICE_KEY}`,
    },
    body: JSON.stringify(args),
  });
  if (!response.ok) throw new Error("rpc_unavailable");
  return response.json();
}

function objectValue(value: unknown): JsonRecord | null {
  if (Array.isArray(value)) return objectValue(value[0]);
  return value && typeof value === "object" ? (value as JsonRecord) : null;
}

Deno.serve(withEdgeResponseContext(async (req: Request) => {
  if (req.method !== "POST") return fail(405, "method_not_allowed");
  const provider = (req.headers.get("x-payment-provider") || "")
    .trim()
    .toLowerCase();
  const signature = req.headers.get("x-payment-signature") || "";
  const eventHeader = (req.headers.get("x-payment-event-id") || "").trim();
  if (!provider || !signature)
    return fail(401, "payment_signature_required");
  let rawBody: string;
  try {
    if (!req.body) return fail(400, "payment_body_invalid");
    rawBody = await readRequestText(req, MAX_BODY_BYTES);
  } catch (error) {
    return error instanceof Error && "status" in error && error.status === 413
      ? fail(413, "payment_body_too_large")
      : fail(400, "payment_body_invalid");
  }
  let payload: JsonRecord;
  try {
    const parsed = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("invalid_payload");
    payload = parsed as JsonRecord;
  } catch {
    return fail(400, "payment_payload_invalid");
  }
  try {
    const config = objectValue(
      await callRpc("saas_payment_adapter_config_v1", { p_provider: provider }),
    );
    const secretEnv =
      typeof config?.webhook_secret_env === "string"
        ? config.webhook_secret_env
        : "";
    const secret = secretEnv ? Deno.env.get(secretEnv) || "" : "";
    if (
      !config ||
      !secret ||
      !(await verifyWebhookSignature(rawBody, signature, secret))
    ) {
      return fail(401, "payment_signature_invalid");
    }
    const payloadEventId =
      typeof payload.event_id === "string" ? payload.event_id.trim() : "";
    if (!payloadEventId) return fail(400, "payment_event_id_required");
    if (eventHeader && eventHeader !== payloadEventId)
      return fail(400, "payment_event_id_mismatch");
    const result = objectValue(
      await callRpc("saas_payment_ingest_webhook_v1", {
        p_provider: provider,
        p_event_id: payloadEventId,
        p_payload: payload,
      }),
    );
    if (!result)
      return fail(502, "payment_reconciliation_unavailable");
    const ok = result.accepted !== false;
    return Response.json({ ok, ...result }, { status: ok ? 200 : 422, headers });
  } catch (error) {
    const code =
      error instanceof Error && error.message === "server_misconfigured"
        ? "payment_webhook_misconfigured"
        : error instanceof Error && error.message === "rpc_unavailable"
          ? "payment_reconciliation_unavailable"
          : "payment_webhook_unavailable";
    console.warn(
      JSON.stringify({ event: "saas_payment_webhook_failed", provider, code }),
    );
    return fail(code === "payment_webhook_misconfigured" ? 503 : 502, code);
  }
}));
