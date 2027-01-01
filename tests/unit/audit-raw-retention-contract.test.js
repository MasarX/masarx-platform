const fs = require('node:fs');
const path = require('node:path');

const directory = path.resolve(__dirname, '../../supabase/migrations');
const migration = fs.readFileSync(
  path.join(directory, fs.readdirSync(directory).find((file) => file.endsWith('_audit_raw_retention_v1.sql'))),
  'utf8',
);

function body(name) {
  return migration.split(`CREATE FUNCTION public.${name}(`)[1].split('END $$;')[0];
}

test('raw deletes require current, serialized custody checks independent of sealing', () => {
  const guard = body('audit_raw_hold_guard_v1');
  expect(guard).toMatch(/transaction_isolation[\s\S]+LOCK TABLE public\.retention_legal_holds IN SHARE MODE;\s+IF public\.audit_raw_held_v1\(audit_row, TG_RELID, clock_timestamp\(\)\) IS NOT FALSE/);
  expect(body('audit_raw_delete_paused_v1')).not.toMatch(/current_setting|RETURN OLD/i);
  expect(migration).toContain('CREATE TRIGGER audit_raw_delete_paused BEFORE DELETE ON public.audit_table_changes');
  expect(migration).not.toMatch(/DELETE FROM|purge_log_retention_v1|SKIP LOCKED/i);
});

test('hold windows use the shared predicate for audit and captured source identities', () => {
  const predicate = body('audit_raw_held_v1');
  for (const relation of ["'public.audit_table_changes'", 'p_leaf::text', 'source_name', 'source_root::text']) {
    expect(predicate).toContain(`public.retention_is_held_v1(${relation},`);
  }
  expect(predicate).not.toMatch(/starts_at|ends_at|released_at/);
});

test('a detached source cannot lose its root hold when the live tree changes', () => {
  const predicate = body('audit_raw_held_v1');
  expect(predicate).toContain('h.record_id = source_id');
  expect(predicate).toContain('source_root IS NULL');
  expect(predicate).toContain('a.partition_name = p_row.table_name');
  expect(predicate).toContain('public.retention_is_held_v1(h.relation_name, source_id, scope_id, p_now)');
});

test.each(['audit_raw_held_v1', 'audit_raw_replay_v1'])('%s pins qualified identifier formatting', name => {
  const settings = body(name).split('AS $$')[0];
  expect(settings).toContain('SET search_path TO pg_catalog, pg_temp');
  expect(settings).toContain('SET quote_all_identifiers TO off');
});

test('the replay trigger uses only the physical identity and canonical UTC key', () => {
  const replay = body('audit_raw_replay_v1');
  expect(migration).toContain('CREATE TRIGGER audit_raw_replay AFTER DELETE ON public.audit_table_changes');
  expect(replay).toContain("SET timezone TO 'UTC'");
  expect(replay).toContain('TG_RELID::regclass::text');
  expect(replay).toContain('public.retention_record_key_v1(');
  expect(replay).not.toMatch(/ON CONFLICT|to_jsonb\(OLD\)|row_old|row_new|request_context/i);
});
