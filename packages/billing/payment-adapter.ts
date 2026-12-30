export type DunningState =
  "due" | "retrying" | "grace" | "suspended" | "resolved";

const encoder = new TextEncoder();

export async function verifyWebhookSignature(
  rawBody: string,
  signature: string,
  secret: string,
): Promise<boolean> {
  if (!rawBody || !signature || !secret) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const encoded = signature.trim().replace(/^sha256=/i, "");
  if (!/^[0-9a-f]{64}$/i.test(encoded)) return false;
  const pairs = encoded.match(/.{2}/g) ?? [];
  const bytes = new Uint8Array(pairs.map((pair) => Number.parseInt(pair, 16)));
  return crypto.subtle.verify("HMAC", key, bytes, encoder.encode(rawBody));
}

export function boundedRetry(
  value: unknown,
  fallback: number,
  maximum: number,
): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isInteger(parsed) && parsed >= 0
    ? Math.min(parsed, maximum)
    : fallback;
}

export function nextDunningState(input: {
  state: DunningState;
  attempt: number;
  maxAttempts: number;
  graceExpired: boolean;
}): DunningState {
  if (input.state === "resolved" || input.state === "suspended")
    return input.state;
  if (input.state === "grace")
    return input.graceExpired ? "suspended" : "grace";
  if (input.attempt < input.maxAttempts) return "retrying";
  return "grace";
}

export function safePaymentErrorCode(value: unknown): string {
  const code = typeof value === "string" ? value.trim().toLowerCase() : "";
  return /^[a-z][a-z0-9_]{2,63}$/.test(code) ? code : "payment_provider_error";
}
