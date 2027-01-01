import { withEdgeResponseContext } from "./_shared/mod.mjs";
import { verifyWebhookSignature } from "./_shared/payment-adapter.ts";

type JsonRecord = Record<string, unknown>;
const SUPABASE_URL =
  Deno.env.get("EDGE_SUPABASE_URL") || Deno.env.get("SUPABASE_URL") || "";
const SERVICE_KEY =
  Deno.env.get("EDGE_SUPABASE_SECRET_KEY") ||
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ||
  Deno.env.get("SERVICE_ROLE_KEY") ||
  "";
const MAX_BODY_BYTES = 1024 * 1024;
const RPC_TIMEOUT_MS = 10_000;

const reply = (status: number, body: JsonRecord) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });

const fail = (status: number, code: string) =>
  reply(status, { ok: false, error: { code } });

async function readRawBody(req: Request): Promise<string> {
  if (!req.body) throw new Error("invalid_body");
  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let raw = "";
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new Error("body_too_large");
    }
    raw += decoder.decode(part.value, { stream: true });
  }
  return raw + decoder.decode();
}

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

Deno.serve((typeof withEdgeResponseContext === "function" ? withEdgeResponseContext : (handler => handler))(async (req: Request) => {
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
    rawBody = await readRawBody(req);
  } catch (error) {
    return error instanceof Error && error.message === "body_too_large"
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
    return reply(result.accepted === false ? 422 : 200, {
      ok: result.accepted !== false,
      ...result,
    });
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
