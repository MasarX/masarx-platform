import type { AbstractIntlMessages } from "next-intl";
import { matchesResourceCategory, type UiCommandDefinition, type UiReadRegistry } from "@masarx/api";
import { commandResourceReadAllowed } from "./dashboard-utils";
import { createUiTranslator, resolveRowDisplayText, resolveUiLocale } from "./i18n";
import {
  normalizeAppHref,
  normalizeBasePath,
  stripBasePath,
} from "./navigation-paths";
import { resolveBaseOrigin, resolveSafeAppBasePath, resolveSafeHref } from "./url-guard";

const SAFE_INTL_COMMAND_KEY_RE = /^[a-zA-Z0-9_-]+$/;

export function normalizeCommandLabelKey(key: string | null | undefined): string {
  if (typeof key !== "string") return "";
  return key.trim().replace(/\./g, "_");
}

export function createCommandLabelResolver(
  options: { locale?: string | null; messages?: AbstractIntlMessages } = {},
) {
  const resolvedLocale =
    typeof resolveUiLocale === "function"
      ? resolveUiLocale(options.locale)
      : (options.locale || "en");
  const localeKey = resolvedLocale.toLowerCase().split("-")[0] ?? "en";
  let commandLabelT: ReturnType<typeof createUiTranslator> | null = null;
  if (typeof createUiTranslator === "function") {
    try {
      commandLabelT = createUiTranslator("ui.dashboard.commandLabels", {
        locale: resolvedLocale,
        messages: options.messages,
      });
    } catch {
      commandLabelT = null;
    }
  }

  return (command: Pick<UiCommandDefinition, "key" | "label" | "label_ar">): string => {
    const rawLabel = typeof command.label === "string" ? command.label.trim() : "";
    const rawKey = typeof command.key === "string" ? command.key.trim() : "";
    const fallback = resolveRowDisplayText(rawLabel || rawKey, command.label_ar, resolvedLocale);

    if (localeKey === "ar" && typeof command.label_ar === "string" && command.label_ar.trim()) {
      return command.label_ar.trim();
    }

    const normalizedKey = normalizeCommandLabelKey(command.key);
    if (
      commandLabelT &&
      normalizedKey &&
      SAFE_INTL_COMMAND_KEY_RE.test(normalizedKey)
    ) {
      let translated: unknown;
      try {
        const has = (commandLabelT as unknown as { has?: unknown }).has;
        if (typeof has === "function" && !has.call(commandLabelT, normalizedKey)) {
          return fallback;
        }
        translated = commandLabelT(normalizedKey);
      } catch {
        translated = null;
      }
      if (typeof translated === "string" && translated.trim() && (localeKey === "ar" || !rawLabel)) {
        return translated;
      }
    }

    return fallback;
  };
}

export function resolveCommandDisplayLabel(
  command: Pick<UiCommandDefinition, "key" | "label" | "label_ar">,
  options: { locale?: string | null; messages?: AbstractIntlMessages } = {},
): string {
  return createCommandLabelResolver(options)(command);
}

type CommandHrefLike = {
  href?: unknown;
};

type CommandRouteTarget = {
  path?: unknown;
  params?: unknown;
};

type CommandRouteTargets = Record<string, CommandRouteTarget | null> | null | undefined;

const normalizeCommandHref = (rawHref: string, basePath: string) => {
  const safePath = resolveSafeHref("", rawHref);
  if (!safePath) return null;
  const trimmed = rawHref.trim();
  if (!trimmed) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null;
  const safeBase = resolveSafeAppBasePath(basePath);
  const normalizedBase = safeBase === null ? "" : normalizeBasePath(safeBase);
  let path = safePath;
  if (safeBase !== null && normalizedBase &&
      path !== normalizedBase && !path.startsWith(`${normalizedBase}/`) &&
      !path.startsWith(`${normalizedBase}?`) && !path.startsWith(`${normalizedBase}#`)) {
    path = `${normalizedBase}${path}`;
  }
  const normalized = normalizeAppHref(path, safeBase ?? undefined);
  return resolveSafeHref("", normalized || path);
};

function appendParams(path: string, params: Record<string, unknown>) {
  const url = new URL(path, resolveBaseOrigin());
  Object.entries(params).forEach(([key, value]) => {
    if (value === undefined || value === null) return;
    const str = String(value).trim();
    if (str) url.searchParams.set(key, str);
  });
  return `${url.pathname}${url.search}${url.hash}`;
}

function resolveRouteTarget(
  command: UiCommandDefinition,
  appBasePath: string,
  appKey?: string | null
) {
  const targets = (command as { route_targets?: CommandRouteTargets }).route_targets;
  if (!targets || typeof targets !== "object") return null;
  const resolvedKey = typeof appKey === "string" ? appKey.trim().toLowerCase() : "";
  if (!resolvedKey) return null;
  const target = targets[resolvedKey];
  if (!target || typeof target !== "object") return null;
  const rawPath = typeof target.path === "string" ? target.path : null;
  if (!rawPath) return null;
  const path = normalizeCommandHref(rawPath, appBasePath);
  if (!path) return null;
  const params =
    target.params && typeof target.params === "object"
      ? (target.params as Record<string, unknown>)
      : null;
  return params ? appendParams(path, params) : path;
}

export function resolveCommandHref(
  command: UiCommandDefinition,
  appBasePath: string,
  appKey?: string | null
) {
  const routeHref = resolveRouteTarget(command, appBasePath, appKey);
  if (routeHref) return routeHref;
  if (command.route_targets != null) return null;
  const candidate = (command as CommandHrefLike).href;
  if (typeof candidate !== "string") return null;
  return normalizeCommandHref(candidate, appBasePath);
}

export function resolveCommandHrefForRouter(
  command: UiCommandDefinition,
  appBasePath: string,
  appKey?: string | null
) {
  const href = resolveCommandHref(command, appBasePath, appKey);
  const safeBase = resolveSafeAppBasePath(appBasePath);
  return href ? stripBasePath(href, safeBase ?? undefined) : null;
}

export function formatCommandBackendReference(command: UiCommandDefinition) {
  return [
    command.workflow_key?.trim() ? `workflow:${command.workflow_key.trim()}` : null,
    command.binding_key?.trim()
      ? `binding:${command.binding_key.trim()}${command.stage_key?.trim() ? `/${command.stage_key.trim()}` : ""}`
      : null,
    command.execution?.rpc?.trim() ? `rpc:${command.execution.rpc.trim()}` : null,
  ].filter(Boolean).join(" | ");
}

export function resolveCommandReadState(
  command: UiCommandDefinition,
  registry: UiReadRegistry | null | undefined,
  capabilities: Set<string>,
): "allowed" | "denied" | "unavailable" {
  const category = command.schema_category?.trim();
  if (!category) return "allowed";
  if (!Array.isArray(registry?.resources)) return "unavailable";
  const resourceCommand = /^resource[:/.]/i.test(category) ||
    registry.resources.some((resource) => matchesResourceCategory(category, resource.key));
  if (!resourceCommand) return "allowed";
  return commandResourceReadAllowed(command, registry, capabilities) ? "allowed" : "denied";
}
