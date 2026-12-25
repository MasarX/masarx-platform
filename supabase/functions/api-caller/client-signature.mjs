export const CLIENT_SIGNATURE_HEADER = "x-masarx-signature";

const utf8 = new TextEncoder();
const toHex = (buffer) =>
  Array.from(new Uint8Array(buffer), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

/** Signs `<unix seconds>.<body>` once per key, so a client can change keys without losing updates. */
export async function clientSignatureHeaders(
  secrets,
  body,
  nowMs = Date.now(),
) {
  if (!Array.isArray(secrets) || secrets.length === 0) return {};
  if (
    typeof body !== "string" ||
    secrets.some((secret) => typeof secret !== "string" || !secret)
  ) {
    throw new Error("client_signature_unavailable");
  }
  const timestamp = Math.floor(nowMs / 1000);
  const signed = utf8.encode(`${timestamp}.${body}`);
  const parts = await Promise.all(
    secrets.map(async (secret) => {
      const key = await crypto.subtle.importKey(
        "raw",
        utf8.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      return `v1=${toHex(await crypto.subtle.sign("HMAC", key, signed))}`;
    }),
  );
  return { [CLIENT_SIGNATURE_HEADER]: [`t=${timestamp}`, ...parts].join(",") };
}
