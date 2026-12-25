import sharedAr from "../../packages/config/messages/ar.json";
import sharedEn from "../../packages/config/messages/en.json";
import consoleAr from "../../apps/console/messages/ar.json";
import consoleEn from "../../apps/console/messages/en.json";
import portalAr from "../../apps/portal/messages/ar.json";
import portalEn from "../../apps/portal/messages/en.json";
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

// User-facing copy never shows an internal identifier (#2140): no snake_case table, policy, RPC or
// status key, no `_v<n>` function name and no dotted capability key such as `settings.read`.
// Scope: the shared catalogs, the Next.js Console and Portal catalogs, the Portal delivery-signing
// strings, the top-level Console V2 catalogs, every Console V2 area catalog (found on disk, so a
// new area file is checked without a list change) and the FieldOps catalogs.

const CATALOGS = {
  "packages/config/messages/en.json": sharedEn,
  "packages/config/messages/ar.json": sharedAr,
  "apps/console/messages/en.json": consoleEn,
  "apps/console/messages/ar.json": consoleAr,
  "apps/portal/messages/en.json": portalEn,
  "apps/portal/messages/ar.json": portalAr,
} as const;

const AREA_CATALOG_DIR = "apps/console-v2/src/lib/seed-raw/i18n/areas";
const areaCatalogs = (locale: string) =>
  fs
    .readdirSync(path.join(__dirname, "../..", AREA_CATALOG_DIR, locale))
    .filter((name) => name.endsWith(".ts"))
    .sort()
    .map((name) => `${AREA_CATALOG_DIR}/${locale}/${name}`);

// TypeScript catalogs, read as source: their app path aliases do not resolve under this Jest config.
const TS_CATALOGS = [
  "apps/console-v2/src/lib/seed-raw/i18n/en.ts",
  "apps/console-v2/src/lib/seed-raw/i18n/ar.ts",
  "apps/portal/app/delivery-signing/i18n/strings.ts",
  ...areaCatalogs("en"),
  ...areaCatalogs("ar"),
  "apps/fieldops/src/i18n/strings-en.ts",
  "apps/fieldops/src/i18n/strings-ar.ts",
];

// Reviewed exceptions, by catalog key in every locale of the catalogs above. Keep this list small.
const ALLOWED: Record<string, string> = {
  "app.configMissing.required":
    "Developer setup notice, shown only when a build has no environment configuration; it lists the environment variable names to set.",
  "app.configMissing.optional":
    "Developer setup notice, shown only when a build has no environment configuration; it lists the environment variable names to set.",
  "integrationRules.events.codeHint": "Example for the event code that the person types into this field.",
  "platformOrganizationSettings.domainsPlaceholder": "Example of a web domain in the field where the person types one.",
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

// Every string a catalog property holds, by key path; a template's `${...}` parts count as arguments.
function sourceLeaves(file: string): Array<[string, string]> {
  const text = fs.readFileSync(path.join(__dirname, "../..", file), "utf8");
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out: Array<[string, string]> = [];
  const visit = (node: ts.Node, key: string) => {
    if (key && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) {
      out.push([key, node.text]);
    } else if (key && ts.isTemplateExpression(node)) {
      out.push([key, node.head.text + node.templateSpans.map((span) => `{}${span.literal.text}`).join("")]);
    } else if (ts.isPropertyAssignment(node)) {
      const name = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : node.name.getText(source);
      visit(node.initializer, key ? `${key}.${name}` : name);
    } else {
      ts.forEachChild(node, (child) => visit(child, key));
    }
  };
  visit(source, "");
  return out;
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

  it("finds the Console V2 area catalogs in both locales", () => {
    const names = (locale: string) => areaCatalogs(locale).map((file) => path.basename(file));
    expect(names("en").length).toBeGreaterThan(0);
    expect(names("ar")).toEqual(names("en"));
  });

  it.each(TS_CATALOGS)("%s", (file) => {
    const strings = sourceLeaves(file);
    expect(strings.length).toBeGreaterThan(0);
    const found = strings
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
