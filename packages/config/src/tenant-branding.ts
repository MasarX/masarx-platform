const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const ISO_CURRENCY = /^[A-Z]{3}$/;
const LOCALE = /^[a-z]{2}(?:-[A-Z]{2})?$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const DEFAULT_PRIMARY = "#2563eb";
const DEFAULT_ACCENT = "#0f766e";
const DEFAULT_INK = "#ffffff";
const DARK_INK = "#111827";

function isHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

/** The browser-safe branding values consumed by every web surface. */
export type TenantBrandingConfig = {
  organizationId: string | null;
  orgName: string;
  logoUrl: string | null;
  primaryColor: string;
  accentColor: string;
  primaryInk: string;
  accentInk: string;
  supportUrl: string | null;
  supportEmail: string | null;
  defaultCurrency: string;
  locale: string;
};

export type TenantBrandingInput = {
  organizationId?: unknown;
  orgName?: unknown;
  /** Organization profile alias retained for the API read contract. */
  name?: unknown;
  logoUrl?: unknown;
  logo_url?: unknown;
  primaryColor?: unknown;
  primary_color?: unknown;
  accentColor?: unknown;
  /** Organization profile uses secondary_color for the accent token. */
  secondaryColor?: unknown;
  secondary_color?: unknown;
  supportUrl?: unknown;
  support_url?: unknown;
  supportEmail?: unknown;
  support_email?: unknown;
  defaultCurrency?: unknown;
  default_currency?: unknown;
  locale?: unknown;
};

export const DEFAULT_TENANT_BRANDING: TenantBrandingConfig = Object.freeze({
  organizationId: null,
  orgName: "MasarX",
  logoUrl: null,
  primaryColor: DEFAULT_PRIMARY,
  accentColor: DEFAULT_ACCENT,
  primaryInk: DEFAULT_INK,
  accentInk: DEFAULT_INK,
  supportUrl: null,
  supportEmail: null,
  defaultCurrency: "USD",
  locale: "en",
});

type ParsedTenantBrandingInput = {
  [key in keyof TenantBrandingInput]?: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseOptionalString(
  record: Record<string, unknown>,
  key: string,
  valid: (value: string) => boolean,
  nullable = false,
): string | null | undefined {
  if (!(key in record) || record[key] === undefined) return undefined;
  if (record[key] === null && nullable) return null;
  if (typeof record[key] !== "string") return undefined;
  const value = record[key].trim();
  return valid(value) ? value : undefined;
}

function parseTenantBrandingInput(input: unknown): ParsedTenantBrandingInput | null {
  if (!isRecord(input)) return null;
  const organizationId = parseOptionalString(input, "organizationId", (value) => value.length > 0 && value.length <= 128);
  const orgName = parseOptionalString(input, "orgName", (value) => value.length > 0 && value.length <= 120);
  const name = parseOptionalString(input, "name", (value) => value.length > 0 && value.length <= 120);
  const logoUrl = parseOptionalString(input, "logoUrl", (value) => isHttpUrl(value), true);
  const logo_url = parseOptionalString(input, "logo_url", (value) => isHttpUrl(value), true);
  const primaryColor = parseOptionalString(input, "primaryColor", (value) => HEX_COLOR.test(value));
  const primary_color = parseOptionalString(input, "primary_color", (value) => HEX_COLOR.test(value));
  const accentColor = parseOptionalString(input, "accentColor", (value) => HEX_COLOR.test(value));
  const secondaryColor = parseOptionalString(input, "secondaryColor", (value) => HEX_COLOR.test(value));
  const secondary_color = parseOptionalString(input, "secondary_color", (value) => HEX_COLOR.test(value));
  const supportUrl = parseOptionalString(input, "supportUrl", (value) => isHttpUrl(value), true);
  const support_url = parseOptionalString(input, "support_url", (value) => isHttpUrl(value), true);
  const supportEmail = parseOptionalString(input, "supportEmail", (value) => EMAIL.test(value), true);
  const support_email = parseOptionalString(input, "support_email", (value) => EMAIL.test(value), true);
  const defaultCurrency = parseOptionalString(input, "defaultCurrency", (value) => ISO_CURRENCY.test(value.toUpperCase()));
  const default_currency = parseOptionalString(input, "default_currency", (value) => ISO_CURRENCY.test(value.toUpperCase()));
  const locale = parseOptionalString(input, "locale", (value) => LOCALE.test(value));

  const hasInvalidField = Object.entries({
    organizationId,
    orgName,
    name,
    logoUrl,
    logo_url,
    primaryColor,
    primary_color,
    accentColor,
    secondaryColor,
    secondary_color,
    supportUrl,
    support_url,
    supportEmail,
    support_email,
    defaultCurrency,
    default_currency,
    locale,
  }).some(([key, value]) => key in input && input[key] !== undefined && value === undefined);
  if (hasInvalidField) return null;

  return {
    organizationId: organizationId === undefined ? undefined : organizationId,
    orgName: orgName === undefined ? undefined : orgName,
    name: name === undefined ? undefined : name,
    logoUrl: logoUrl === undefined ? undefined : logoUrl,
    logo_url: logo_url === undefined ? undefined : logo_url,
    primaryColor: primaryColor === undefined ? undefined : primaryColor,
    primary_color: primary_color === undefined ? undefined : primary_color,
    accentColor: accentColor === undefined ? undefined : accentColor,
    secondaryColor: secondaryColor === undefined ? undefined : secondaryColor,
    secondary_color: secondary_color === undefined ? undefined : secondary_color,
    supportUrl: supportUrl === undefined ? undefined : supportUrl,
    support_url: support_url === undefined ? undefined : support_url,
    supportEmail: supportEmail === undefined ? undefined : supportEmail,
    support_email: support_email === undefined ? undefined : support_email,
    defaultCurrency: defaultCurrency?.toUpperCase() ?? undefined,
    default_currency: default_currency?.toUpperCase() ?? undefined,
    locale: locale ?? undefined,
  };
}

function isTenantBrandingConfig(input: unknown): input is TenantBrandingConfig {
  if (!isRecord(input)) return false;
  const value = input as Record<keyof TenantBrandingConfig, unknown>;
  const logoUrl = value.logoUrl;
  const supportUrl = value.supportUrl;
  const supportEmail = value.supportEmail;
  return (
    (typeof value.organizationId === "string" || value.organizationId === null) &&
    typeof value.orgName === "string" && value.orgName.length >= 1 && value.orgName.length <= 120 &&
    (typeof logoUrl === "string" || logoUrl === null) &&
    (logoUrl === null || (typeof logoUrl === "string" && isHttpUrl(logoUrl))) &&
    typeof value.primaryColor === "string" && HEX_COLOR.test(value.primaryColor) &&
    typeof value.accentColor === "string" && HEX_COLOR.test(value.accentColor) &&
    typeof value.primaryInk === "string" && HEX_COLOR.test(value.primaryInk) &&
    typeof value.accentInk === "string" && HEX_COLOR.test(value.accentInk) &&
    (typeof supportUrl === "string" || supportUrl === null) &&
    (supportUrl === null || (typeof supportUrl === "string" && isHttpUrl(supportUrl))) &&
    (typeof supportEmail === "string" || supportEmail === null) &&
    (supportEmail === null || (typeof supportEmail === "string" && EMAIL.test(supportEmail))) &&
    typeof value.defaultCurrency === "string" && ISO_CURRENCY.test(value.defaultCurrency) &&
    typeof value.locale === "string" && LOCALE.test(value.locale) &&
    contrastRatio(value.primaryColor, value.primaryInk) >= 4.5 &&
    contrastRatio(value.accentColor, value.accentInk) >= 4.5
  );
}

/** Full, validated output contract retained without shipping the full Zod runtime to the shell. */
export const tenantBrandingConfigSchema = {
  safeParse(input: unknown):
    | { success: true; data: TenantBrandingConfig }
    | { success: false; error: Error } {
    return isTenantBrandingConfig(input)
      ? { success: true, data: input }
      : { success: false, error: new Error("invalid tenant branding config") };
  },
};

function safeHttpUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

function relativeLuminance(hex: string): number {
  const channels = [1, 3, 5].map(
    (offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255,
  );
  const linear = channels.map((channel) =>
    channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

function contrastRatio(first: string, second: string): number {
  const light = Math.max(relativeLuminance(first), relativeLuminance(second));
  const dark = Math.min(relativeLuminance(first), relativeLuminance(second));
  return (light + 0.05) / (dark + 0.05);
}

function contrastSafeToken(
  color: string,
): { color: string; ink: string } | null {
  const normalized = color.toUpperCase();
  if (!HEX_COLOR.test(normalized)) return null;
  if (contrastRatio(normalized, DEFAULT_INK) >= 4.5)
    return { color: normalized, ink: DEFAULT_INK };
  if (contrastRatio(normalized, DARK_INK) >= 4.5)
    return { color: normalized, ink: DARK_INK };
  return null;
}

function isValidCurrency(currency: string): boolean {
  if (!ISO_CURRENCY.test(currency)) return false;
  try {
    new Intl.NumberFormat("en", { style: "currency", currency }).format(0);
    return true;
  } catch {
    return false;
  }
}

function resolveFallbackBranding(
  fallback: Partial<TenantBrandingConfig>,
): TenantBrandingConfig {
  const organizationId =
    typeof fallback.organizationId === "string" &&
    fallback.organizationId.trim().length > 0
      ? fallback.organizationId.trim()
      : null;
  const orgName =
    typeof fallback.orgName === "string" && fallback.orgName.trim().length > 0
      ? fallback.orgName.trim().slice(0, 120)
      : DEFAULT_TENANT_BRANDING.orgName;
  const primary =
    typeof fallback.primaryColor === "string"
      ? contrastSafeToken(fallback.primaryColor)
      : null;
  const accent =
    typeof fallback.accentColor === "string"
      ? contrastSafeToken(fallback.accentColor)
      : null;
  const defaultCurrency =
    typeof fallback.defaultCurrency === "string" &&
    isValidCurrency(fallback.defaultCurrency.trim().toUpperCase())
      ? fallback.defaultCurrency.trim().toUpperCase()
      : DEFAULT_TENANT_BRANDING.defaultCurrency;
  const locale =
    typeof fallback.locale === "string" && LOCALE.test(fallback.locale.trim())
      ? fallback.locale.trim()
      : DEFAULT_TENANT_BRANDING.locale;
  const logoUrl =
    typeof fallback.logoUrl === "string" ? safeHttpUrl(fallback.logoUrl) : null;
  const supportUrl =
    typeof fallback.supportUrl === "string"
      ? safeHttpUrl(fallback.supportUrl)
      : null;
  const supportEmail =
    typeof fallback.supportEmail === "string" &&
    EMAIL.test(fallback.supportEmail.trim())
      ? fallback.supportEmail.trim()
      : null;

  return {
    organizationId,
    orgName,
    logoUrl,
    primaryColor: primary?.color ?? DEFAULT_TENANT_BRANDING.primaryColor,
    accentColor: accent?.color ?? DEFAULT_TENANT_BRANDING.accentColor,
    primaryInk: primary?.ink ?? DEFAULT_TENANT_BRANDING.primaryInk,
    accentInk: accent?.ink ?? DEFAULT_TENANT_BRANDING.accentInk,
    supportUrl,
    supportEmail,
    defaultCurrency,
    locale,
  };
}

/**
 * Resolves untrusted organization configuration to a complete, safe contract.
 * Any malformed value rejects the whole row and returns the supplied fallback,
 * keeping partial branding from producing an inaccessible or unsafe chrome.
 */
export function resolveTenantBranding(
  input: unknown,
  fallback: Partial<TenantBrandingConfig> = {},
): TenantBrandingConfig {
  const safeFallback = resolveFallbackBranding(fallback);
  const value = parseTenantBrandingInput(input ?? {});
  if (!value) return safeFallback;
  const primary = contrastSafeToken(
    value.primaryColor ?? value.primary_color ?? safeFallback.primaryColor,
  );
  const accent = contrastSafeToken(
    value.accentColor ??
      value.secondaryColor ??
      value.secondary_color ??
      safeFallback.accentColor,
  );
  if (!primary || !accent) return safeFallback;

  const logoInput =
    value.logoUrl !== undefined ? value.logoUrl : value.logo_url;
  const supportUrlInput =
    value.supportUrl !== undefined ? value.supportUrl : value.support_url;
  const supportEmailInput =
    value.supportEmail !== undefined ? value.supportEmail : value.support_email;
  const logoUrl =
    logoInput === undefined ? safeFallback.logoUrl : safeHttpUrl(logoInput);
  const supportUrl =
    supportUrlInput === undefined
      ? safeFallback.supportUrl
      : safeHttpUrl(supportUrlInput);
  const defaultCurrency =
    value.defaultCurrency ??
    value.default_currency ??
    safeFallback.defaultCurrency;
  const locale = value.locale ?? safeFallback.locale;
  if (!isValidCurrency(defaultCurrency) || !LOCALE.test(locale))
    return safeFallback;

  return {
    organizationId: value.organizationId ?? safeFallback.organizationId,
    orgName: value.orgName ?? value.name ?? safeFallback.orgName,
    logoUrl,
    primaryColor: primary.color,
    accentColor: accent.color,
    primaryInk: primary.ink,
    accentInk: accent.ink,
    supportUrl,
    supportEmail:
      supportEmailInput === undefined
        ? safeFallback.supportEmail
        : supportEmailInput,
    defaultCurrency,
    locale,
  };
}

export function validateTenantBrandingConfig(
  input: unknown,
): input is TenantBrandingConfig {
  return tenantBrandingConfigSchema.safeParse(input ?? {}).success;
}
