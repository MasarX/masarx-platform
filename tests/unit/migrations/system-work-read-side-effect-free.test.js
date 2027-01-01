const fs = require('fs');
const path = require('path');

const migration = fs.readFileSync(
  path.join(__dirname, '../../../supabase/migrations/20261230112612_system_work_runtime_controls_v1.sql'),
  'utf8',
);

describe('SystemWork read side-effect boundary', () => {
  test.each(['ui_system_work_v1', 'system_work_live_queue_v1'])('%s is read-only', (name) => {
    const body = migration.split(`FUNCTION public.${name}(`)[1].split('$function$;')[0];
    expect(body).toMatch(/LANGUAGE (?:plpgsql|sql) STABLE/);
    expect(body).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|MERGE|PERFORM|CALL)\b/i);
    expect(body).not.toMatch(/\b(?:payload|reason_detail|raw_payload|error_message)\b/);
  });

  test('neither role can refresh or expose a raw queue through the read RPC', () => {
    expect(migration).not.toContain('system_work_sync_queue_projection_v1');
    expect(migration).toContain(
      'REVOKE ALL ON FUNCTION public.system_work_live_queue_v1(uuid,text,uuid) FROM PUBLIC, anon, authenticated, service_role;',
    );
    expect(migration).toMatch(/IF v_platform THEN\s+v_org := NULLIF\(btrim\(p_args->>'organization_id'/);
    expect(migration).toContain('FROM public.system_work_live_queue_v1(v_org) q');
  });
});
