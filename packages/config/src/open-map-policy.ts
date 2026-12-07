import { OPEN_MAP_PUBLIC_ASSETS } from "./public-assets";

export type OpenMapBounds = { minLng: number; maxLng: number; minLat: number; maxLat: number };
export type OpenMapCamera = { padding: { top: number; right: number; bottom: number; left: number }; singlePointZoom: number; maxZoom: number };
export type OpenRasterMapStyle = { version: 8; sources: Record<string, { type: "raster"; tiles: string[]; tileSize: 256 | 512; attribution: string; minzoom?: number; maxzoom?: number }>; layers: Array<{ id: string; type: "raster"; source: string }> };
export type OpenMapTilePolicy = { tileUrlTemplate: string; allowedTileHosts: string[]; usageTier: string; cacheRequired: boolean; sameOriginProxyAllowed: boolean; attributionLabel: string; attributionUrl: string };
export type OpenMapPolicy = OpenMapTilePolicy & { camera: OpenMapCamera; loadTimeoutMs: number };
export type OpenMapFailureReason = "unconfigured" | "unsupported" | "insecure" | "unapproved" | "attribution";
export type OpenMapTilePolicyDetail =
  | "missing_template"
  | "missing_tokens"
  | "invalid_url"
  | "insecure_scheme"
  | "proprietary_provider"
  | "missing_allowed_hosts"
  | "host_not_allowed"
  | "same_origin_proxy_unapproved"
  | "direct_public_osm_unapproved"
  | "cache_required_unapproved"
  | "missing_attribution_label"
  | "invalid_attribution_url";
export type OpenMapTilePolicyValidation =
  | { ok: false; reason: OpenMapFailureReason; detail: OpenMapTilePolicyDetail }
  | { ok: true; tileUrlTemplate: string; relative: boolean; attributionLabel: string; attributionUrl: string };
export type OpenMapConfiguration =
  | { ok: false; reason: OpenMapFailureReason }
  | { ok: true; style: OpenRasterMapStyle; camera: OpenMapCamera; attributionLabel: string; attributionUrl: string; loadTimeoutMs: number };

export const OPEN_MAP_ATTRIBUTION_LABEL = OPEN_MAP_PUBLIC_ASSETS.attributionLabel;
export const OPEN_MAP_ATTRIBUTION_URL = OPEN_MAP_PUBLIC_ASSETS.attributionUrl;
export const OPEN_MAP_PUBLIC_OSM_TILE_HOST = OPEN_MAP_PUBLIC_ASSETS.publicTileHost;
export const OPEN_MAP_PUBLIC_OSM_TILE_URL_TEMPLATE = OPEN_MAP_PUBLIC_ASSETS.publicTileUrlTemplate;
export const OPEN_MAP_SAME_ORIGIN_HOST = OPEN_MAP_PUBLIC_ASSETS.sameOriginHost;
export const OPEN_MAP_DEFAULT_TILE_URL_TEMPLATE = OPEN_MAP_PUBLIC_ASSETS.defaultSameOriginTileUrlTemplate;

const PROPRIETARY_HOST = /mapbox|maps\.google|googleapis|google\.com\/maps|virtualearth|bing\.com|hereapi|here\.com|tomtom|maptiler|arcgis/i;
const TOKENS = ["{z}", "{x}", "{y}"] as const;
const MAX_WEB_MERCATOR_LAT = 85.0511;
const SYNTHETIC_RELATIVE_ORIGIN = "https://open-map.invalid";

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function text(value: unknown): string { return typeof value === "string" ? value.trim() : ""; }

export function isValidOpenMapBounds(bounds: OpenMapBounds): boolean {
  return (
    Number.isFinite(bounds.minLng) &&
    Number.isFinite(bounds.maxLng) &&
    Number.isFinite(bounds.minLat) &&
    Number.isFinite(bounds.maxLat) &&
    bounds.minLng >= -180 &&
    bounds.maxLng <= 180 &&
    bounds.minLat >= -MAX_WEB_MERCATOR_LAT &&
    bounds.maxLat <= MAX_WEB_MERCATOR_LAT &&
    bounds.maxLng > bounds.minLng &&
    bounds.maxLat > bounds.minLat
  );
}

export function normalizeOpenMapAttributionLabel(label?: string | null): string {
  return String(label ?? "")
    .replace(/Ã‚Â©/g, "\u00a9")
    .replace(/Â©/g, "\u00a9")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeOpenMapTilePolicy(value: unknown): OpenMapTilePolicy {
  const tile = record(value);
  const hosts = tile.allowed_hosts ?? tile.allowedHosts ?? tile.allowedTileHosts;
  return {
    tileUrlTemplate: text(tile.url_template ?? tile.urlTemplate ?? tile.tileUrlTemplate),
    allowedTileHosts: Array.isArray(hosts) ? hosts.filter((host): host is string => typeof host === "string").map((host) => host.trim().toLowerCase()).filter(Boolean) : [],
    usageTier: text(tile.usage_tier ?? tile.usageTier),
    cacheRequired: (tile.cache_required ?? tile.cacheRequired) !== false,
    sameOriginProxyAllowed: (tile.same_origin_proxy_allowed ?? tile.sameOriginProxyAllowed) === true,
    attributionLabel: text(tile.attribution_label ?? tile.attributionLabel),
    attributionUrl: text(tile.attribution_url ?? tile.attributionUrl),
  };
}

export function getOpenMapPolicyReasonMessage(detail: OpenMapTilePolicyDetail): string {
  switch (detail) {
    case "missing_template":
    case "missing_tokens":
    case "invalid_url":
      return "Set a valid map tile source before opening this map.";
    case "insecure_scheme":
      return "Use an approved secure map tile source before opening this map.";
    case "proprietary_provider":
      return "Maps must use an approved free and open provider.";
    case "missing_allowed_hosts":
    case "host_not_allowed":
      return "Approved map tile hosts must be configured before this map can render.";
    case "same_origin_proxy_unapproved":
      return "Same-origin map tile proxy must be approved before this map can render.";
    case "direct_public_osm_unapproved":
      return "Direct public OpenStreetMap tiles are not approved for this tenant environment.";
    case "cache_required_unapproved":
      return "Production maps must use the approved cached tile source.";
    case "missing_attribution_label":
    case "invalid_attribution_url":
      return "Show the required OpenStreetMap attribution before opening this map.";
  }
}

export function getOpenMapOperatorMessage(detail?: OpenMapTilePolicyDetail): string {
  if (!detail) return "Set a valid default map area before opening the map.";
  switch (detail) {
    case "proprietary_provider":
      return "Use an approved free/open map provider before opening this map.";
    case "missing_attribution_label":
    case "invalid_attribution_url":
      return "Show the required OpenStreetMap attribution before opening this map.";
    case "insecure_scheme":
    case "same_origin_proxy_unapproved":
    case "direct_public_osm_unapproved":
    case "cache_required_unapproved":
      return "Use an approved secure map tile source before opening this map.";
    case "missing_template":
    case "missing_tokens":
    case "invalid_url":
      return "Set a valid map tile source before opening this map.";
    case "missing_allowed_hosts":
    case "host_not_allowed":
      return "Check the map setup before opening this map.";
  }
}

export function evaluateOpenMapTilePolicy(
  policy: OpenMapTilePolicy,
  options?: { webOrigin?: string; requireWebOrigin?: boolean },
): OpenMapTilePolicyValidation {
  const template = policy.tileUrlTemplate.trim();
  if (!template) return { ok: false, reason: "unconfigured", detail: "missing_template" };
  if (!TOKENS.every((token) => template.includes(token))) {
    return { ok: false, reason: "unconfigured", detail: "missing_tokens" };
  }
  // Reject network-path and backslash URL normalization: neither is a same-origin path.
  if (template.startsWith("//") || template.includes("\\")) {
    return { ok: false, reason: "insecure", detail: "invalid_url" };
  }
  const relative = template.startsWith("/");
  if (relative && options?.requireWebOrigin && !options.webOrigin) {
    return { ok: false, reason: "unsupported", detail: "same_origin_proxy_unapproved" };
  }
  let parsed: URL;
  try {
    const sample = template.replaceAll("{z}", "0").replaceAll("{x}", "0").replaceAll("{y}", "0");
    parsed = new URL(sample, relative ? (options?.webOrigin ?? SYNTHETIC_RELATIVE_ORIGIN) : undefined);
  } catch {
    return { ok: false, reason: "insecure", detail: "invalid_url" };
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash) {
    return { ok: false, reason: "insecure", detail: "insecure_scheme" };
  }
  if (PROPRIETARY_HOST.test(parsed.hostname) || PROPRIETARY_HOST.test(template)) {
    return { ok: false, reason: "unapproved", detail: "proprietary_provider" };
  }
  if (policy.allowedTileHosts.length === 0) {
    return { ok: false, reason: "unapproved", detail: "missing_allowed_hosts" };
  }
  if (relative) {
    if (!policy.sameOriginProxyAllowed || !policy.allowedTileHosts.includes(OPEN_MAP_SAME_ORIGIN_HOST)) {
      return { ok: false, reason: "unapproved", detail: "same_origin_proxy_unapproved" };
    }
  } else {
    const host = parsed.hostname.toLowerCase();
    if (!policy.allowedTileHosts.includes(host)) {
      return { ok: false, reason: "unapproved", detail: "host_not_allowed" };
    }
    if (host === OPEN_MAP_PUBLIC_OSM_TILE_HOST && policy.usageTier !== "local_dev_light") {
      return { ok: false, reason: "unapproved", detail: "direct_public_osm_unapproved" };
    }
    if (policy.cacheRequired && policy.usageTier !== "local_dev_light") {
      return { ok: false, reason: "unapproved", detail: "cache_required_unapproved" };
    }
  }
  const normalizedLabel = normalizeOpenMapAttributionLabel(policy.attributionLabel);
  if (!normalizedLabel.toLowerCase().includes("openstreetmap")) {
    return { ok: false, reason: "attribution", detail: "missing_attribution_label" };
  }
  if (policy.attributionUrl !== OPEN_MAP_ATTRIBUTION_URL) {
    return { ok: false, reason: "attribution", detail: "invalid_attribution_url" };
  }
  return {
    ok: true,
    tileUrlTemplate: template,
    relative,
    attributionLabel: policy.attributionLabel,
    attributionUrl: policy.attributionUrl,
  };
}

// URL/policy admissibility is not proof of a provider's price or live tile readiness.
export function resolveOpenMapConfiguration(
  policy: OpenMapPolicy,
  runtime: "web" | "native" | "unsupported",
  webOrigin?: string,
): OpenMapConfiguration {
  if (runtime === "unsupported") return { ok: false, reason: "unsupported" };
  const evaluated = evaluateOpenMapTilePolicy(policy, {
    webOrigin: runtime === "web" ? webOrigin : undefined,
    requireWebOrigin: true,
  });
  if (!evaluated.ok) return { ok: false, reason: evaluated.reason };
  const url = evaluated.relative ? new URL(webOrigin!).origin + evaluated.tileUrlTemplate : evaluated.tileUrlTemplate;
  // Fixed style structure cannot inject arbitrary remote styles, glyphs, sprites or HTML.
  return {
    ok: true,
    camera: policy.camera,
    loadTimeoutMs: policy.loadTimeoutMs,
    attributionLabel: evaluated.attributionLabel,
    attributionUrl: evaluated.attributionUrl,
    style: { version: 8, sources: { tiles: { type: "raster", tiles: [url], tileSize: 256, attribution: "" } }, layers: [{ id: "tiles", type: "raster", source: "tiles" }] },
  };
}
