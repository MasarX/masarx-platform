import { createUiTranslator, resolveUiTranslatorMessages } from "./i18n";

type RoleLabelOptions = Parameters<typeof createUiTranslator>[1];

/** An own member only, so a key such as "constructor" never reads an inherited one. */
const readOwn = (value: unknown, key: string): unknown =>
  value && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;

/**
 * The signed-in user's role as its catalog label (`ui.roleLabels.roles`) in the active language, or the translated
 * "Team member" fallback for an empty or unlisted key; never the raw role key (#2261). Display only: access stays
 * decided on the server.
 */
export function resolveUiRoleLabel(roleKey: string | null | undefined, options?: RoleLabelOptions): string {
  const labels = readOwn(readOwn(readOwn(resolveUiTranslatorMessages(options), "ui"), "roleLabels"), "roles");
  const key = (roleKey ?? "").trim().toLowerCase();
  const label = key ? readOwn(labels, key) : undefined;
  if (typeof label === "string" && label.trim()) return label;
  return createUiTranslator("ui.roleLabels", options)("fallback");
}
