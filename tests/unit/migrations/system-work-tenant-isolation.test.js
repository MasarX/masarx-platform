const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(
  path.join(__dirname, '../../../supabase/migrations/20261230112612_system_work_runtime_controls_v1.sql'),
  'utf8',
);

function functionBody(name, signature = '') {
  const start = migration.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(${signature}`);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = migration.indexOf('\n$function$;', start);
  expect(end).toBeGreaterThan(start);
  return migration.slice(start, end);
}

describe('SystemWork tenant isolation', () => {
  test('binding locks retain the organization predicate', () => {
    const action = functionBody('ui_system_work_action_v1', 'p_args jsonb');
    expect(action).toMatch(
      /WHERE organization_id = v_org\s+AND\s+source_kind = v_source_kind\s+AND\s+source_id = v_source_id AND id = v_item_id FOR UPDATE;/,
    );
  });

  test('projection upserts and source bindings are organization-scoped', () => {
    expect(migration).toContain('ON CONFLICT (organization_id, source_kind, source_id) DO NOTHING');
    expect(migration).toContain('ON public.system_work_queue_items (organization_id, source_kind, source_id)');
    expect(migration).toContain(
      'CREATE OR REPLACE FUNCTION public.system_work_apply_source_action_v1(\n  p_source_kind TEXT,\n  p_source_id UUID,\n  p_organization_id UUID,',
    );
  });

  test('renderer claims keep both parts of the job key', () => {
    const lease = migration.split('FUNCTION public.lease_label_jobs(')[1].split('$$;')[0];
    expect(lease).toContain('SELECT lj.id, lj.organization_id');
    expect(lease.split('LIMIT v_max_jobs')[0]).toMatch(
      /NOT EXISTS \(\s*SELECT FROM public\.label_jobs sibling\s+WHERE sibling\.id = lj\.id AND sibling\.organization_id <> lj\.organization_id\s*\)/,
    );
    expect(lease).toContain('WHERE lj.id = candidate.id AND lj.organization_id = candidate.organization_id');
  });

  test('source-only actions reject collisions instead of choosing a tenant', () => {
    const wrapper = functionBody(
      'system_work_apply_source_action_v1',
      '\n  p_source_kind TEXT,\n  p_source_id UUID,\n  p_action TEXT,\n  p_reason TEXT',
    );
    expect(wrapper).toContain('SELECT organization_id INTO STRICT');
    expect(wrapper).toContain('WHEN too_many_rows THEN');
    expect(wrapper).toMatch(/Canonical work item is ambiguous/);
  });
});
