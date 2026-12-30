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
  if (req.method !== "POST")
    return reply(405, { ok: false, error: { code: "method_not_allowed" } });
  const provider = (req.headers.get("x-payment-provider") || "")
    .trim()
    .toLowerCase();
  const signature = req.headers.get("x-payment-signature") || "";
  const eventHeader = (req.headers.get("x-payment-event-id") || "").trim();
  if (!provider || !signature)
    return reply(401, {
      ok: false,
      error: { code: "payment_signature_required" },
    });
  let rawBody: string;
  try {
    rawBody = await readRawBody(req);
  } catch (error) {
    return reply(
      error instanceof Error && error.message === "body_too_large" ? 413 : 400,
      {
        ok: false,
        error: {
          code:
            error instanceof Error && error.message === "body_too_large"
              ? "payment_body_too_large"
              : "payment_body_invalid",
        },
      },
    );
  }
  let payload: JsonRecord;
  try {
    const parsed = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("invalid_payload");
    payload = parsed as JsonRecord;
  } catch {
    return reply(400, {
      ok: false,
      error: { code: "payment_payload_invalid" },
    });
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
      return reply(401, {
        ok: false,
        error: { code: "payment_signature_invalid" },
      });
    }
    const payloadEventId =
      typeof payload.event_id === "string" ? payload.event_id.trim() : "";
    if (!payloadEventId)
      return reply(400, {
        ok: false,
        error: { code: "payment_event_id_required" },
      });
    if (eventHeader && eventHeader !== payloadEventId)
      return reply(400, {
        ok: false,
        error: { code: "payment_event_id_mismatch" },
      });
    const result = objectValue(
      await callRpc("saas_payment_ingest_webhook_v1", {
        p_provider: provider,
        p_event_id: payloadEventId,
        p_payload: payload,
      }),
    );
    if (!result)
      return reply(502, {
        ok: false,
        error: { code: "payment_reconciliation_unavailable" },
      });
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
    return reply(code === "payment_webhook_misconfigured" ? 503 : 502, {
      ok: false,
      error: { code },
    });
  }
}));
