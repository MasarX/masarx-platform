"use strict";
const fs = require("node:fs");
const source = fs.readFileSync(
  "supabase/migrations/20261231160001_saas_usage_billing_operations_v1.sql",
  "utf8",
);
const metering = fs.readFileSync(
  "supabase/migrations/202601312020_saas_usage_metering_v1.sql",
  "utf8",
);

function validateCatalog(sql) {
  const rows =
    sql.match(/INSERT INTO public\.saas_entitlement_catalog\b[^;]+;/)?.[0] ??
    "";
  const required = [
    ...metering.matchAll(
      /\('usage_metric', '([\w.]+)', [^\n]+"default_unit":"(\w+)"/g,
    ),
  ];
  if (!required.length) throw new Error("Usage metric seeds not found");
  const matches = [
    ...rows.matchAll(
      /^[ \t]*\('([\w.]+)', '([\w.-]+)', '(\w+)', 'month', '([^']+)', '([^']+)'\)/gm,
    ),
  ];
  for (const [, metric, unit] of required) {
    if (
      !matches.some(
        ([, key, , u, en, ar]) =>
          key === metric && u === unit && en.trim() && ar.trim(),
      )
    )
      throw new Error(`Missing monthly entitlement: ${metric}/${unit}`);
  }
  return required.length;
}

if (require.main === module)
  console.log(
    `Validated ${validateCatalog(source)} SaaS entitlement catalog rows`,
  );
module.exports = { source, validateCatalog };
