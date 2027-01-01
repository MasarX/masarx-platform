const UTC_SUFFIX = /(?:Z|[+-]00:00)$/;
const VERSIONED_PATH = /(?:^|\/)v[0-9]+(?:\/|$)/;

export const parseApiUtcInstant = (value, label = "sunset") => {
  if (typeof value !== "string" || !value.trim() || !UTC_SUFFIX.test(value.trim())) {
    throw new Error(`${label} must be an ISO-8601 UTC timestamp`);
  }
  const timestamp = Date.parse(value.trim());
  if (!Number.isFinite(timestamp)) throw new Error(`${label} must be an ISO-8601 UTC timestamp`);
  return new Date(timestamp);
};

export const validateApiDeprecationLink = (value, label = "deprecation link") => {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} is required`);
  let parsed;
  try { parsed = new URL(value.trim(), "https://docs.masarx.example.invalid"); } catch { throw new Error(`${label} must be a valid URL or path`); }
  if (!/^https?:$/.test(parsed.protocol) || !VERSIONED_PATH.test(parsed.pathname)) {
    throw new Error(`${label} must include a versioned path such as /v1/`);
  }
  return value.trim();
};

export const applyApiDeprecationHeaders = (headers, config, now = new Date()) => {
  const out = headers instanceof Headers ? headers : new Headers(headers || {});
  if (!config || config.deprecated !== true) return out;
  const sunset = parseApiUtcInstant(config.sunset);
  const link = validateApiDeprecationLink(config.link);
  if (!(now instanceof Date) || Number.isNaN(now.valueOf())) throw new Error("now must be a valid Date");
  out.set("Deprecation", "true");
  out.set("Sunset", sunset.toUTCString());
  out.set("Link", `<${link}>; rel="deprecation"`);
  return out;
};

export const readApiDeprecationConfig = (functionName) => {
  const key = `EDGE_API_DEPRECATION_${String(functionName || "").replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}`;
  const raw = globalThis.Deno?.env?.get?.(key) || "";
  if (!raw) return null;
  let parsed;
  try { parsed = JSON.parse(raw); } catch (error) { throw new Error(`${key} must be valid JSON: ${error.message}`); }
  if (!parsed || typeof parsed !== "object") throw new Error(`${key} must be an object`);
  return { deprecated: true, sunset: parsed.sunset, link: parsed.link };
};
