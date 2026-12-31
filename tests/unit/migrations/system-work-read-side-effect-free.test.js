const fs = require('fs');
const path = require('path');

const migration = fs.readFileSync(
  path.join(
    __dirname,
    '..',
    '..',
    '..',
    'supabase',
    'migrations',
    '20261230112612_system_work_runtime_controls_v1.sql',
  ),
  'utf8',
);

function functionBody(name) {
  const start = migration.indexOf(`CREATE OR REPLACE FUNCTION public.${name}`);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = migration.indexOf('\n$function$;', start);
  expect(end).toBeGreaterThan(start);
  return migration.slice(start, end);
}

describe('SystemWork read side-effect boundary', () => {
  test('tenant-capable read RPC only reaches the sync behind the platform guard', () => {
    const read = functionBody('ui_system_work_v1');
    expect(read).toMatch(/IF\s+v_platform\s+THEN[\s\S]*PERFORM\s+public\.system_work_sync_queue_projection_v1\(\);[\s\S]*END IF;/);
    expect(read).not.toMatch(/\b(?:INSERT|UPDATE|DELETE)\s+INTO?\b/i);
  });

  test('projection sync remains worker-only', () => {
    expect(migration).toContain(
      'REVOKE ALL ON FUNCTION public.system_work_sync_queue_projection_v1(), public.system_work_apply_source_action_v1(text, uuid, uuid, text, text), public.system_work_apply_source_action_v1(text, uuid, text, text)\n  FROM PUBLIC, anon, authenticated, service_role;',
    );
    expect(migration).toContain(
      'GRANT EXECUTE ON FUNCTION public.system_work_sync_queue_projection_v1(), public.system_work_apply_source_action_v1(text, uuid, uuid, text, text), public.system_work_apply_source_action_v1(text, uuid, text, text) TO service_role;',
    );
  });
});
