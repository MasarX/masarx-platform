import sharedAr from "../../packages/config/messages/ar.json";
import sharedEn from "../../packages/config/messages/en.json";
import consoleAr from "../../apps/console/messages/ar.json";
import consoleEn from "../../apps/console/messages/en.json";
import portalAr from "../../apps/portal/messages/ar.json";
import portalEn from "../../apps/portal/messages/en.json";

// User-facing copy never shows an internal identifier (#2140): no snake_case table, policy, RPC or
// status key, no `_v<n>` function name and no dotted capability key such as `settings.read`.
// Scope: the shared catalogs and the Next.js Console and Portal catalogs. The Console V2 area
// catalogs (apps/console-v2/src/lib/seed-raw/i18n/areas/*) and the FieldOps catalogs
// (apps/fieldops/src/i18n/strings-*.ts) still have instances; #2167 fixes them and adds them here.

const CATALOGS = {
  "packages/config/messages/en.json": sharedEn,
  "packages/config/messages/ar.json": sharedAr,
  "apps/console/messages/en.json": consoleEn,
  "apps/console/messages/ar.json": consoleAr,
  "apps/portal/messages/en.json": portalEn,
  "apps/portal/messages/ar.json": portalAr,
} as const;

// Reviewed exceptions, by catalog key in every locale of the catalogs above. Keep this list small.
const ALLOWED: Record<string, string> = {
  "app.configMissing.required":
    "Developer setup notice, shown only when a build has no environment configuration; it lists the environment variable names to set.",
  "app.configMissing.optional":
    "Developer setup notice, shown only when a build has no environment configuration; it lists the environment variable names to set.",
};

// JavaScript `\w` is ASCII, so an identifier next to Arabic letters is still found.
const SNAKE_CASE = /(?<![\w.{])[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+(?![\w}])/g;
const VERSION_SUFFIX = /_v\d+\b/g;
const CAPABILITY_KEY = /(?<![\w./@-])[a-z][a-z_]*\.[a-z][a-z_]*(?![\w./-])/g;
// ICU argument names (`{resourceKey}`, `{count, plural, ...}`) are not shown, so they are removed first.
const ICU_ARGUMENT = /\{\s*[A-Za-z_]\w*\s*(?=[,}])/g;

function leaves(value: unknown, prefix = ""): Array<[string, string]> {
  if (typeof value === "string") return [[prefix, value]];
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.entries(value).flatMap(([key, child]) => leaves(child, prefix ? `${prefix}.${key}` : key));
}

function internalIdentifiers(text: string): string[] {
  const shown = text.replace(ICU_ARGUMENT, "{");
  return [SNAKE_CASE, VERSION_SUFFIX, CAPABILITY_KEY].flatMap((pattern) => shown.match(pattern) ?? []);
}

describe("user-facing catalog copy has no internal identifiers (#2140)", () => {
  it.each(Object.entries(CATALOGS))("%s", (_name, catalog) => {
    const found = leaves(catalog)
      .filter(([key]) => !(key in ALLOWED))
      .map(([key, value]) => ({ key, identifiers: internalIdentifiers(value) }))
      .filter(({ identifiers }) => identifiers.length > 0);
    expect(found).toEqual([]);
  });

  it("keeps every allowlist entry in use", () => {
    const allLeaves = Object.values(CATALOGS).flatMap((catalog) => leaves(catalog));
    const stale = Object.keys(ALLOWED).filter((key) =>
      !allLeaves.some(([leafKey, value]) => leafKey === key && internalIdentifiers(value).length > 0));
    expect(stale).toEqual([]);
  });

  it.each([
    ["Route-first operations shell driven by ui_navigation and ui_read_registry.", ["ui_navigation", "ui_read_registry"]],
    ["Requires workflow_runs.write capability.", ["workflow_runs", "workflow_runs.write"]],
    ["example_workflow_v1", ["example_workflow_v1", "_v1"]],
    ["محظور بموجب shipment_operation_policy: {detail}", ["shipment_operation_policy"]],
    ["تتطلب هذه الصفحة الصلاحية `settings.read`.", ["settings.read"]],
  ] as Array<[string, string[]]>)("flags %s", (text, identifiers) => {
    expect(internalIdentifiers(text)).toEqual(identifiers);
  });

  it.each([
    "{count, plural, one {# row on this page.} other {# rows on this page.}}",
    "Resource {resource_key} was not found.",
    "For example, e.g. a same-day delivery.",
    "name@example.com",
    "Customer self-service and tracking",
  ])("does not flag %s", (text) => {
    expect(internalIdentifiers(text)).toEqual([]);
  });
});
