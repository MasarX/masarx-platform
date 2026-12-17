import type { MobileLocaleMode } from "./mobile-shell-display";
import { resolveFieldOpsUserTypeLabel } from "./i18n/role-label";

/**
 * The signed-in user's `user_type` in the display language, from the shared `user_type` catalog (#1288): an unlisted
 * role reads as the translated fallback, never a raw or title-cased key. Never silently "Driver": a missing role
 * renders as an empty string so the shell header can hide the role line.
 */
export function resolveMobileRoleLabel(roleValue: unknown, locale: MobileLocaleMode): string {
  if (typeof roleValue !== "string" || !roleValue.trim()) return "";
  return resolveFieldOpsUserTypeLabel(roleValue, locale);
}

export function resolveMobileRoleCode(roleLabel: unknown): string {
  if (typeof roleLabel !== "string") return "";
  // A tenant's role name arrives bidi-isolated in Arabic (#1288); the initial is its first letter, not the isolate.
  const trimmed = roleLabel.replace(/[\u2066-\u2069]/g, "").trim();
  if (!trimmed) return "";
  return trimmed.charAt(0).toUpperCase();
}

export function resolveMobileShellHeaderLines(appName: string, roleValue: unknown, locale: MobileLocaleMode) {
  const safeAppName = String(appName || "MasarX Field Ops").trim() || "MasarX Field Ops";
  const canonicalAppName = /^field\s*ops$/i.test(safeAppName)
    ? "MasarX Field Ops"
    : safeAppName;
  return { title: canonicalAppName, role: resolveMobileRoleLabel(roleValue, locale) };
}

export function resolveMobileShellHeaderTitle(appName: string, roleValue: unknown, locale: MobileLocaleMode): string {
  const { title, role } = resolveMobileShellHeaderLines(appName, roleValue, locale);
  return role ? `${title} \u00B7 ${role}` : title;
}
