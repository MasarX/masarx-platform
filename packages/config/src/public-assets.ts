import * as publicAssetsImport from "../public-assets.json";

export type OpenMapPublicAssetsConfig = {
  readonly attributionLabel: string;
  readonly attributionUrl: string;
  readonly publicTileHost: string;
  readonly publicTileUrlTemplate: string;
  readonly sameOriginHost: string;
  readonly defaultSameOriginTileUrlTemplate: string;
  readonly landingAttributionHtml: string;
  readonly reason: string;
};

export type WebFontsPublicAssetsConfig = {
  readonly preconnectApiOrigin: string;
  readonly preconnectStaticOrigin: string;
  readonly consoleV2StylesheetUrl: string;
  readonly fieldopsWebStylesheetUrl: string;
  readonly reason: string;
};

export type PublicAssetsConfig = {
  readonly version: number;
  readonly openMap: OpenMapPublicAssetsConfig;
  readonly webFonts: WebFontsPublicAssetsConfig;
};

function unwrapJsonImport(value: unknown): unknown {
  let current: unknown = value;
  while (
    current &&
    typeof current === "object" &&
    !Array.isArray(current) &&
    Object.prototype.hasOwnProperty.call(current, "default")
  ) {
    const next = (current as { default?: unknown }).default;
    if (!next || typeof next !== "object" || Array.isArray(next)) break;
    current = next;
  }
  return current;
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Invalid public assets config: ${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Invalid public assets config: ${label} must be a non-empty string`);
  }
  return value.trim();
}

function requireHttpsUrl(value: unknown, label: string): string {
  const raw = requireNonEmptyString(value, label);
  if (raw.includes("\\")) {
    throw new Error(`Invalid public assets config: ${label} must not contain backslashes`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid public assets config: ${label} must be a valid HTTPS URL`);
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.origin === "null" ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  ) {
    throw new Error(`Invalid public assets config: ${label} must be a clean HTTPS URL`);
  }
  return raw;
}

function requireHttpsOrigin(value: unknown, label: string): string {
  const raw = requireHttpsUrl(value, label);
  const parsed = new URL(raw);
  if (parsed.pathname !== "/" || parsed.search) {
    throw new Error(`Invalid public assets config: ${label} must be a bare HTTPS origin`);
  }
  return parsed.origin;
}

function requireTileTemplate(value: unknown, label: string, requireHttps: boolean): string {
  const raw = requireNonEmptyString(value, label);
  if (raw.includes("\\")) {
    throw new Error(`Invalid public assets config: ${label} must not contain backslashes`);
  }
  for (const token of ["{z}", "{x}", "{y}"]) {
    if (!raw.includes(token)) {
      throw new Error(`Invalid public assets config: ${label} must include ${token}`);
    }
  }
  const sample = raw.replaceAll("{z}", "0").replaceAll("{x}", "0").replaceAll("{y}", "0");
  if (requireHttps) {
    requireHttpsUrl(sample, label);
  } else {
    if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("#")) {
      throw new Error(`Invalid public assets config: ${label} must be a clean same-origin path`);
    }
    let parsed: URL;
    try {
      parsed = new URL(sample, "https://open-map.invalid");
    } catch {
      throw new Error(`Invalid public assets config: ${label} must be a clean same-origin path`);
    }
    if (
      parsed.origin !== "https://open-map.invalid" ||
      parsed.username ||
      parsed.password ||
      parsed.hash
    ) {
      throw new Error(`Invalid public assets config: ${label} must be a clean same-origin path`);
    }
  }
  return raw;
}

export function validatePublicAssetsConfig(input: unknown): PublicAssetsConfig {
  const root = requireRecord(unwrapJsonImport(input), "root");
  if (typeof root.version !== "number" || !Number.isInteger(root.version) || root.version < 1) {
    throw new Error("Invalid public assets config: version must be a positive integer");
  }

  const openMap = requireRecord(root.openMap, "openMap");
  const webFonts = requireRecord(root.webFonts, "webFonts");

  const attributionUrl = requireHttpsUrl(openMap.attributionUrl, "openMap.attributionUrl");
  const publicTileUrlTemplate = requireTileTemplate(
    openMap.publicTileUrlTemplate,
    "openMap.publicTileUrlTemplate",
    true,
  );
  const publicTileHost = requireNonEmptyString(openMap.publicTileHost, "openMap.publicTileHost").toLowerCase();
  const parsedPublicTileHost = new URL(
    publicTileUrlTemplate.replaceAll("{z}", "0").replaceAll("{x}", "0").replaceAll("{y}", "0"),
  ).hostname.toLowerCase();
  if (parsedPublicTileHost !== publicTileHost) {
    throw new Error("Invalid public assets config: openMap.publicTileHost must match openMap.publicTileUrlTemplate");
  }

  return {
    version: root.version,
    openMap: {
      attributionLabel: requireNonEmptyString(openMap.attributionLabel, "openMap.attributionLabel"),
      attributionUrl,
      publicTileHost,
      publicTileUrlTemplate,
      sameOriginHost: requireNonEmptyString(openMap.sameOriginHost, "openMap.sameOriginHost").toLowerCase(),
      defaultSameOriginTileUrlTemplate: requireTileTemplate(
        openMap.defaultSameOriginTileUrlTemplate,
        "openMap.defaultSameOriginTileUrlTemplate",
        false,
      ),
      landingAttributionHtml: requireNonEmptyString(
        openMap.landingAttributionHtml,
        "openMap.landingAttributionHtml",
      ),
      reason: requireNonEmptyString(openMap.reason, "openMap.reason"),
    },
    webFonts: {
      preconnectApiOrigin: requireHttpsOrigin(webFonts.preconnectApiOrigin, "webFonts.preconnectApiOrigin"),
      preconnectStaticOrigin: requireHttpsOrigin(webFonts.preconnectStaticOrigin, "webFonts.preconnectStaticOrigin"),
      consoleV2StylesheetUrl: requireHttpsUrl(webFonts.consoleV2StylesheetUrl, "webFonts.consoleV2StylesheetUrl"),
      fieldopsWebStylesheetUrl: requireHttpsUrl(
        webFonts.fieldopsWebStylesheetUrl,
        "webFonts.fieldopsWebStylesheetUrl",
      ),
      reason: requireNonEmptyString(webFonts.reason, "webFonts.reason"),
    },
  };
}

export const PUBLIC_ASSETS_CONFIG: PublicAssetsConfig = validatePublicAssetsConfig(publicAssetsImport);
export const OPEN_MAP_PUBLIC_ASSETS: OpenMapPublicAssetsConfig = PUBLIC_ASSETS_CONFIG.openMap;
export const WEB_FONTS_PUBLIC_ASSETS: WebFontsPublicAssetsConfig = PUBLIC_ASSETS_CONFIG.webFonts;
