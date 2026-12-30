"use strict";
const fs = require("node:fs");
const path = require("node:path");
const migration = path.join(
  process.cwd(),
  "supabase/migrations/20261230130011_saas_usage_billing_operations_v1.sql",
);
const source = fs.readFileSync(migration, "utf8");
const required = [
  ["shipments.created", "shipment"],
  ["tasks.completed", "task"],
  ["scan_events.ingested", "scan_event"],
  ["location_pings.ingested", "location_ping"],
  ["routes.optimized", "route"],
  ["pod.artifacts.stored", "pod_artifact"],
  ["api.requests", "api_request"],
];
for (const [operation, resource] of required) {
  const row = new RegExp(
    `\\('${operation.replaceAll(".", "\\.")}', '${resource}', 'count', '(day|month|year)'`,
  );
  if (!row.test(source))
    throw new Error(
      `Missing entitlement catalog row: ${operation}/${resource}`,
    );
}
if (!source.includes("UNIQUE (operation_key, resource_key, unit, period)"))
  throw new Error("Catalog uniqueness contract missing");
console.log(`Validated ${required.length} SaaS entitlement catalog rows`);
