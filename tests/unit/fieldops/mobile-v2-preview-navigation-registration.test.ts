import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { MOBILE_V2_PREVIEW_NAV_PAYLOAD } from "../../../apps/fieldops/src/fixtures/mobile-v2-nav-fixtures";

const migrations = resolve(__dirname, "../../../supabase/migrations");
const packFile = "202605101800_mobile_v2_navigation_pack_v1.sql";
const todayFile = "20261130020447_fieldops_v2_driver_today_navigation_v1.sql";
const arabicFile = "20261130190845_fieldops_v2_navigation_arabic_labels_v1.sql";
const wordingFile = "20261201123456_fieldops_v2_navigation_arabic_label_wording_v1.sql";
const readMigration = (file: string) => readFileSync(resolve(migrations, file), "utf8");

function sqlLiteral(sql: string, pattern: RegExp): string {
  const value = sql.match(pattern)?.[1];
  if (value === undefined) throw new Error("Missing FieldOps navigation registration: " + pattern);
  return value;
}

type NavigationLabel = { id: string; label: string; label_ar?: string };

function readItem(sql: string, variable: string): NavigationLabel {
  const fields = sqlLiteral(sql, new RegExp(
    "\\b" + variable + " (?:CONSTANT )?JSONB := jsonb_build_object\\(([\\s\\S]*?)\\r?\\n  \\);",
  ));
  // Decode the literal key/value pairs in the registered JSONB item.
  const json = fields.replace(/^(\s*'[^']+')\s*,/gm, "$1:").replace(
    /'(?:[^']|'')*'|jsonb_build_array\s*\(|\)|\b(?:TRUE|FALSE|NULL)\b/gi,
    (token) => {
      if (token.startsWith("'")) return JSON.stringify(token.slice(1, -1).replace(/''/g, "'"));
      if (token.startsWith("jsonb_build_array")) return "[";
      if (token === ")") return "]";
      return token.toLowerCase();
    },
  );
  return JSON.parse("{" + json + "}");
}

function readLabelMap<T>(file: string): Record<string, T> {
  const json = sqlLiteral(readMigration(file), /v_labels CONSTANT JSONB := '(\{[\s\S]*?\})'::jsonb;/);
  return JSON.parse(json);
}

test("preview Home matches the migrated FieldOps V2 navigation", () => {
  const pack = readMigration(packFile);
  const [, id, label, itemVariables] = pack.match(
    /v_v2_home_section := jsonb_build_object\(\s*'id', '([^']+)',\s*'label', '([^']+)',\s*'items', jsonb_build_array\(([\s\S]*?)\)/,
  ) ?? [];
  if (!id || !label || !itemVariables) throw new Error("Missing V2 Home section in " + packFile);
  const items = itemVariables.split(",").map((variable) => readItem(pack, variable.trim()));
  // The driver Today migration appends to the Home array.
  items.push(readItem(readMigration(todayFile), "v_today"));

  const arabic = readLabelMap<{ en: string; ar: string }>(arabicFile);
  const wording = readLabelMap<{ from: string; to: string }>(wordingFile);
  const home: NavigationLabel = { id, label };
  for (const entry of [home, ...items]) {
    const translation = arabic[entry.id];
    if (translation && entry.label_ar === undefined && entry.label === translation.en) entry.label_ar = translation.ar;
    const update = wording[entry.id];
    if (update && entry.label_ar === update.from) entry.label_ar = update.to;
  }

  const preview = MOBILE_V2_PREVIEW_NAV_PAYLOAD.apps.mobile.sections;
  expect(preview.filter((section) => section.id === id)).toStrictEqual([{ ...home, items }]);

  // Require the comparison to account for later migrations that target Home.
  const homeIds = new RegExp("['\"](?:" + [id, ...items.map((item) => item.id)].join("|") + ")['\"]");
  const unaccounted = readdirSync(migrations)
    .filter((file) => file.endsWith(".sql") && file > wordingFile)
    .filter((file) => {
      const sql = readMigration(file);
      return /\bui_navigation\b/i.test(sql) && homeIds.test(sql);
    });
  expect(unaccounted).toEqual([]);
});
