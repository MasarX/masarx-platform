const fs = require("node:fs");
const path = require("node:path");
const { describe, expect, it } = require("@jest/globals");

const file = path.join(
  process.cwd(),
  "supabase/migrations/20261230130011_saas_usage_billing_operations_v1.sql",
);
const sql = fs.readFileSync(file, "utf8");

describe("SaaS usage and billing operations migration", () => {
  it("keeps the catalog complete and keyset APIs tenant scoped", () => {
    for (const operation of [
      "shipments.created",
      "tasks.completed",
      "scan_events.ingested",
      "location_pings.ingested",
      "routes.optimized",
      "pod.artifacts.stored",
      "api.requests",
    ]) {
      expect(sql).toContain(`('${operation}'`);
    }
    expect(sql).toContain("(u.occurred_at, u.id) < (v_at, v_id)");
    expect(sql).toContain("organization_id = v_org");
    expect(sql).toContain("'has_more'");
    expect(sql).toContain("'last_error_code'");
    expect(sql).toContain(
      "NULLIF(btrim(p_cursor->>'occurred_at'), '') IS NULL",
    );
    expect(sql).toContain("NULLIF(btrim(p_cursor->>'id'), '') IS NULL");
    for (const policy of [
      "saas_entitlement_catalog_read",
      "saas_entitlement_overrides_read",
      "saas_billing_operation_metrics_read",
      "saas_billing_renewal_queue_read",
      "saas_billing_dunning_replays_read",
    ]) {
      expect(sql).toContain(`CREATE POLICY ${policy}`);
      expect(sql).toContain("TO authenticated, ui_rpc_executor");
    }
    expect(sql).not.toContain("actor_name");
  });
});
