import { timingSafeEqual } from "node:crypto";

const encoder = new TextEncoder();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_REQUEST_BYTES = 32 * 1024;

export const integrityReply = (status, code = "") =>
  Response.json(status === 200 ? { verified: true } : { error: code }, {
    status,
    headers: { "Cache-Control": "no-store" },
  });

export const isIntegrityUserId = (value) => typeof value === "string" && UUID.test(value);

export function matchesIntegrityServiceKey(req, configuredKey) {
  const key = req.headers.get("apikey");
  if (!key || !configuredKey) return false;
  const provided = encoder.encode(key);
  const expected = encoder.encode(configuredKey);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

export async function readIntegrityRequest(req) {
  const reader = req.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let raw = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_REQUEST_BYTES) return null;
      raw += decoder.decode(value, { stream: true });
    }
    const body = JSON.parse(raw + decoder.decode());
    if (!isIntegrityUserId(body?.challenge_id) ||
      typeof body.challenge !== "string" || !/^[0-9a-f]{64}$/.test(body.challenge) ||
      typeof body.integrity_token !== "string" ||
      !/^[A-Za-z0-9._~=+/-]{1,24576}$/.test(body.integrity_token)) return null;
    return {
      challenge_id: body.challenge_id,
      challenge: body.challenge,
      integrity_token: body.integrity_token,
      user_id: isIntegrityUserId(body.user_id) ? body.user_id : null,
    };
  } catch {
    return null;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export const integrityFetch = (url, options, timeout = 5_000) =>
  fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(timeout) });

export async function handleAndroidIntegrityIngress(req, getUserId, verify) {
  if (req.method !== "POST") return integrityReply(405, "method_not_allowed");
  const token = req.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token) return integrityReply(401, "authentication_required");
  try {
    const userId = await getUserId(token);
    if (!isIntegrityUserId(userId)) return integrityReply(401, "authentication_required");
    const body = await readIntegrityRequest(req);
    if (!body) return integrityReply(400, "invalid_request");
    // Session identity wins over any user ID in the request.
    return await verify({ ...body, user_id: userId });
  } catch {
    return integrityReply(503, "verification_unavailable");
  }
}
