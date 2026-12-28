const fs = require("node:fs");
const path = require("node:path");

const migrationPath = path.resolve(
  __dirname,
  "../../../supabase/migrations/20261227195000_public_tracking_live_poll_no_shipment_lock_v1.sql",
);
const pgtapPath = path.resolve(
  __dirname,
  "../../../supabase/tests/pgtap/0zz_public_tracking_live_poll_no_shipment_lock_v1.sql",
);

const migrationSql = fs.readFileSync(migrationPath, "utf8");
const pgtapSql = fs.readFileSync(pgtapPath, "utf8");

const payloadFn =
  migrationSql.match(
    /CREATE OR REPLACE FUNCTION public\.public_tracking_live_payload_v1\(p_session_id uuid, p_policy jsonb\)[\s\S]*?\$function\$;/,
  )?.[0] || "";

const triggerFn =
  migrationSql.match(
    /CREATE OR REPLACE FUNCTION public\.remove_ended_public_tracking_live_cell_v1\(\)[\s\S]*?\$function\$;/,
  )?.[0] || "";

describe("Issue #1267: public tracking poll avoids shipment row locks", () => {
  test("public_tracking_live_payload_v1 removes FOR SHARE / FOR UPDATE on shipments and uses read-only fast path", () => {
    expect(payloadFn).toBeTruthy();
    expect(payloadFn).not.toMatch(/\bFOR\s+(NO\s+KEY\s+)?(UPDATE|SHARE)\b/i);
    expect(payloadFn).not.toContain("pg_advisory_unlock");
    expect(payloadFn).toContain(
      "pg_catalog.pg_try_advisory_xact_lock(v_lock_key)",
    );
    expect(payloadFn).toContain(
      "pg_catalog.hashtextextended(\n            'public_tracking_live_cell:' || v_stop.client_id::text || ':' || v_stop.shipment_id::text,\n            0::bigint",
    );
    expect(payloadFn).toContain(
      "UPDATE public.public_tracking_live_cells cell",
    );
    expect(payloadFn).toContain(
      "PERFORM set_config('lock_timeout', '50ms', true);",
    );
    expect(payloadFn).toContain(
      "WHEN lock_not_available OR deadlock_detected THEN",
    );

    const fastPathRead = payloadFn.indexOf("INTO v_existing_cell");
    const tryLock = payloadFn.indexOf("pg_catalog.pg_try_advisory_xact_lock");
    const recheckStatus = payloadFn.indexOf("INTO v_still_active");
    const updateCell = payloadFn.indexOf(
      "UPDATE public.public_tracking_live_cells cell",
    );
    const insertCell = payloadFn.indexOf(
      "INSERT INTO public.public_tracking_live_cells AS cell",
    );
    expect(fastPathRead).toBeGreaterThan(-1);
    expect(tryLock).toBeGreaterThan(fastPathRead);
    expect(recheckStatus).toBeGreaterThan(tryLock);
    expect(updateCell).toBeGreaterThan(recheckStatus);
    expect(insertCell).toBeGreaterThan(updateCell);
  });

  test("remove_ended_public_tracking_live_cell_v1 coordinates with the exact same advisory lock key and preserves grants", () => {
    expect(triggerFn).toBeTruthy();
    expect(triggerFn).toContain("SECURITY DEFINER");
    expect(triggerFn).toContain("SET search_path TO pg_catalog, pg_temp");
    expect(triggerFn).toContain("pg_catalog.pg_advisory_xact_lock(");
    expect(triggerFn).toContain(
      "'public_tracking_live_cell:' || OLD.client_id::text || ':' || OLD.id::text",
    );
    expect(migrationSql).toContain(
      "REVOKE ALL ON FUNCTION public.remove_ended_public_tracking_live_cell_v1()\n  FROM PUBLIC, anon, authenticated, service_role;",
    );
    expect(migrationSql).toContain(
      "GRANT EXECUTE ON FUNCTION public.remove_ended_public_tracking_live_cell_v1() TO postgres, ui_rpc_executor;",
    );
    expect(migrationSql).toContain(
      "REVOKE ALL ON FUNCTION public.public_tracking_live_payload_v1(uuid, jsonb) FROM PUBLIC, anon, authenticated;",
    );
    expect(migrationSql).toContain(
      "GRANT EXECUTE ON FUNCTION public.public_tracking_live_payload_v1(uuid, jsonb) TO service_role;",
    );
  });

  test("pgTAP regression fixture covers lock-free polls, 60s refresh, and cooldown retention", () => {
    expect(pgtapSql).toContain("SELECT plan(15);");
    expect(pgtapSql).toContain(
      "\\yFOR\\s+(NO\\s+KEY\\s+|KEY\\s+)?(UPDATE|SHARE)\\y",
    );
    expect(pgtapSql).toContain(
      "non-area poll acquires no shipment row lock and leaves shipment xmax untouched",
    );
    expect(pgtapSql).toContain(
      "cached poll within 60s takes zero row lock on the shipment tuple",
    );
    expect(pgtapSql).toContain(
      "periodic 60s live cell refresh takes zero row lock on the shipment tuple",
    );
    expect(pgtapSql).toContain(
      "leaving out_for_delivery removes the live cell and preserves the cooldown timestamp",
    );
  });
});
