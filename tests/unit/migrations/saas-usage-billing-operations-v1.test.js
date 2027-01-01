const { describe, expect, it } = require("@jest/globals");
const {
  source: sql,
  validateCatalog,
} = require("../../../scripts/ci-hosted/saas-entitlement-catalog-check.cjs");

describe("SaaS usage and billing operations", () => {
  it("rejects incomplete metric seeds, wrong units and absent labels", () => {
    expect(validateCatalog(sql)).toBeGreaterThanOrEqual(7);
    for (const [operation, resource] of [
      ["shipments.created", "shipment"],
      ["tasks.completed", "task"],
      ["scan_events.ingested", "scan_event"],
      ["location_pings.ingested", "location_ping"],
      ["routes.optimized", "route"],
      ["pod.artifacts.stored", "pod_artifact"],
      ["api.requests", "api_request"],
    ])
      expect(sql).toContain(`('${operation}', '${resource}', 'count', 'month'`);
    for (const value of [
      sql.replace("'api.requests'", "'other.metric'"),
      sql.replace("'api_request', 'count'", "'api_request', 'seconds'"),
      sql.replace("'طلبات الواجهة البرمجية'", "' '"),
    ])
      expect(() => validateCatalog(value)).toThrow("api.requests/count");
    expect(sql).toContain("UNIQUE (operation_key, resource_key, unit, period)");
    expect(sql).toContain(
      "UNIQUE NULLS NOT DISTINCT (catalog_id, organization_id)",
    );
  });

  it("bounds tenant pages before joins and never copies private runner details", () => {
    expect(sql).toContain("(u.occurred_at, u.id) < (v_at, v_id)");
    expect(sql).toContain("v_at IS NULL OR NOT isfinite(v_at) OR v_id IS NULL");
    expect(sql).toContain(
      "ORDER BY u.occurred_at DESC, u.id DESC LIMIT v_limit + 1",
    );
    expect(sql).toContain(
      "FROM public.saas_billing_run_receipts WHERE organization_id = v_org",
    );
    expect(sql).toContain(
      "FROM public.saas_payment_dunning WHERE organization_id = v_org",
    );
    expect(sql).toContain("i.organization_id = v_org AND i.status = 'open'");
    expect(sql).toContain(
      "d.organization_id = v_org AND d.invoice_id = p_invoice_id",
    );
    expect(sql).not.toMatch(/actor_name|last_error_detail|sqlerrm/i);
    expect(sql).not.toMatch(/CREATE TABLE public.saas_billing_/);
    expect(sql).not.toMatch(/GRANT (ALL|SELECT|UPDATE|INSERT) ON/i);
    expect(sql).toContain("TO authenticated;");
  });
});
