import { isLoopbackHostname } from "./cors.mjs";

export type CallbackSurface = "portal" | "console_v2";
export type AccessScopeType = "client" | "sender" | "tenant" | "platform";

export type SurfaceOriginConfig = {
  consoleV2Origin?: string;
  consoleV2AllowedOrigins?: string;
  portalOrigin?: string;
  portalAllowedOrigins?: string;
};

export type ParsedSurfaceAllowlist = {
  defaultOrigin: string;
  allowedOrigins: Set<string>;
  valid: boolean;
};

export const AUTH_CALLBACK_PATH = "/auth/callback";

const PORTAL_SCOPES = new Set<string>(["client", "sender"]);
const CONSOLE_SCOPES = new Set<string>(["tenant", "platform"]);

const isDisallowedRedirectHost = (host: string): boolean => {
  const normalized = String(host || "").trim().toLowerCase().replace(/\.+$/, "");
  if (!normalized) return true;
  // objectives:allow LOCALHOST Justification: explicit denylist guard so hosted auth callbacks cannot target loopback/local domains.
  return (
    isLoopbackHostname(normalized) ||
    normalized === "0.0.0.0" ||
    normalized.endsWith(".local")
  );
};

export const resolveCallbackSurface = (accessScopeType: unknown): CallbackSurface | null => {
  const scope = typeof accessScopeType === "string" ? accessScopeType.trim().toLowerCase() : "";
  if (PORTAL_SCOPES.has(scope)) return "portal";
  if (CONSOLE_SCOPES.has(scope)) return "console_v2";
  return null;
};

export const parseExactHostedOrigin = (value: unknown): string => {
  if (typeof value !== "string") return "";
  const raw = value.trim();
  if (!raw || /[\s*]/u.test(raw)) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return "";
    if (parsed.username || parsed.password) return "";
    if (raw !== parsed.origin) return "";
    if (isDisallowedRedirectHost(parsed.hostname)) return "";
    return parsed.origin;
  } catch {
    return "";
  }
};

export const parseSurfaceOriginAllowlist = (
  primaryRaw?: string,
  allowlistRaw?: string,
): ParsedSurfaceAllowlist => {
  const primaryText = typeof primaryRaw === "string" ? primaryRaw.trim() : "";
  const allowlistText = typeof allowlistRaw === "string" ? allowlistRaw.trim() : "";

  let primaryOrigin = "";
  if (primaryText) {
    if (primaryText.includes(",")) {
      return { defaultOrigin: "", allowedOrigins: new Set(), valid: false };
    }
    primaryOrigin = parseExactHostedOrigin(primaryText);
    if (!primaryOrigin) {
      return { defaultOrigin: "", allowedOrigins: new Set(), valid: false };
    }
  }

  const extraOrigins: string[] = [];
  if (allowlistText) {
    const rawEntries = allowlistText.split(",");
    for (const rawEntry of rawEntries) {
      if (!rawEntry || /[\s*]/u.test(rawEntry)) {
        return { defaultOrigin: "", allowedOrigins: new Set(), valid: false };
      }
      const origin = parseExactHostedOrigin(rawEntry);
      if (!origin) {
        return { defaultOrigin: "", allowedOrigins: new Set(), valid: false };
      }
      extraOrigins.push(origin);
    }
  }

  const allowedOrigins = new Set<string>();
  if (primaryOrigin) allowedOrigins.add(primaryOrigin);
  for (const origin of extraOrigins) allowedOrigins.add(origin);

  const defaultOrigin = primaryOrigin || extraOrigins[0] || "";
  return { defaultOrigin, allowedOrigins, valid: true };
};

export const hasCompleteCallbackSurfaceConfig = (config: SurfaceOriginConfig): boolean => {
  const consoleSurface = parseSurfaceOriginAllowlist(
    config.consoleV2Origin,
    config.consoleV2AllowedOrigins,
  );
  const portalSurface = parseSurfaceOriginAllowlist(
    config.portalOrigin,
    config.portalAllowedOrigins,
  );
  if (!consoleSurface.valid || !portalSurface.valid) return false;
  return Boolean(consoleSurface.defaultOrigin && portalSurface.defaultOrigin);
};

const resolveAllowedCallerCallbackUrl = (
  callerRedirectTo: unknown,
  allowedOrigins: Set<string>,
  callbackPath: string,
): string => {
  if (typeof callerRedirectTo !== "string") return "";
  const raw = callerRedirectTo.trim();
  if (!raw || allowedOrigins.size === 0) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return "";
    if (parsed.username || parsed.password) return "";
    if (isDisallowedRedirectHost(parsed.hostname)) return "";
    if (!allowedOrigins.has(parsed.origin)) return "";
    if (parsed.pathname !== callbackPath || parsed.search || parsed.hash) return "";
    return new URL(callbackPath, parsed.origin).toString();
  } catch {
    return "";
  }
};

export const resolveAuthCallbackUrl = (params: {
  accessScopeType: unknown;
  callerRedirectTo?: unknown;
  config: SurfaceOriginConfig;
  callbackPath?: string;
}): string => {
  const surface = resolveCallbackSurface(params.accessScopeType);
  if (!surface) return "";
  const callbackPath = params.callbackPath || AUTH_CALLBACK_PATH;
  const allowlist = surface === "portal"
    ? parseSurfaceOriginAllowlist(params.config.portalOrigin, params.config.portalAllowedOrigins)
    : parseSurfaceOriginAllowlist(params.config.consoleV2Origin, params.config.consoleV2AllowedOrigins);
  if (!allowlist.valid || !allowlist.defaultOrigin) return "";

  const matchedCaller = resolveAllowedCallerCallbackUrl(
    params.callerRedirectTo,
    allowlist.allowedOrigins,
    callbackPath,
  );
  if (matchedCaller) return matchedCaller;
  return new URL(callbackPath, allowlist.defaultOrigin).toString();
};
