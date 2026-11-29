import { createHash, sign } from "node:crypto";
import { Buffer } from "node:buffer";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const PLAY_SCOPE = "https://www.googleapis.com/auth/playintegrity";

const base64Json = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

async function postJson(url, options, send, wait) {
  const first = await send(url, options);
  if (first.status !== 429 && first.status < 500) return first;
  void first.body?.cancel().catch(() => {});
  await wait(250);
  return send(url, options);
}

export async function decodeGoogleIntegrityToken(
  packageName, token, credentials, send, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
) {
  const account = JSON.parse(credentials || "{}");
  if (typeof account?.client_email !== "string" || !account.client_email ||
      typeof account.private_key !== "string" || !account.private_key) {
    throw new Error("Play Integrity credentials unavailable");
  }
  const issued = Math.floor(Date.now() / 1000);
  const claims = {
    iss: account.client_email,
    scope: PLAY_SCOPE,
    aud: TOKEN_URL,
    iat: issued,
    exp: issued + 300,
  };
  const unsigned = `${base64Json({ alg: "RS256", typ: "JWT" })}.${base64Json(claims)}`;
  const signature = sign("RSA-SHA256", Buffer.from(unsigned), account.private_key).toString("base64url");
  const access = await postJson(TOKEN_URL, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${signature}`,
    }),
  }, send, wait);
  if (!access.ok) throw new Error("Play Integrity authorization failed");
  const accessToken = (await access.json()).access_token;
  if (typeof accessToken !== "string" || !accessToken) throw new Error("Play Integrity authorization failed");

  const decoded = await postJson(
    `https://playintegrity.googleapis.com/v1/${encodeURIComponent(packageName)}:decodeIntegrityToken`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ integrity_token: token }),
    },
    send, wait,
  );
  if (decoded.status === 400) return null;
  if (!decoded.ok) throw new Error("Play Integrity decode unavailable");
  return (await decoded.json()).tokenPayloadExternal ?? null;
}

export async function verifyAndroidIntegrity(body, rpc, decode) {
  const key = {
    p_challenge_id: body.challenge_id,
    p_user_id: body.user_id,
    p_token_sha256: createHash("sha256").update(body.integrity_token).digest("hex"),
  };
  try {
    const reservation = await rpc("begin_android_play_integrity_v1", { ...key, p_challenge: body.challenge });
    if (reservation?.status === "verified") return 200;
    if (reservation?.status === "rate_limited") return 429;
    if (reservation?.status !== "verify" || typeof reservation.package_name !== "string") return 403;

    const verdict = await decode(reservation.package_name, body.integrity_token);
    if (!verdict) return 403;
    const result = await rpc("finish_android_play_integrity_v1", {
      ...key,
      p_result: {
        request_package: verdict.requestDetails?.requestPackageName,
        request_hash: verdict.requestDetails?.requestHash,
        timestamp_ms: verdict.requestDetails?.timestampMillis,
        app_package: verdict.appIntegrity?.packageName,
        app_verdict: verdict.appIntegrity?.appRecognitionVerdict,
        device_verdicts: verdict.deviceIntegrity?.deviceRecognitionVerdict,
        licensing_verdict: verdict.accountDetails?.appLicensingVerdict,
      },
    });
    return result === true ? 200 : 403;
  } catch {
    return 503;
  }
}
