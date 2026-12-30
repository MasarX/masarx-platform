const fs = require('fs');
const path = require('path');

describe('webhook destination catalog migration contract', () => {
  const migrationPath = path.join(
    process.cwd(),
    'supabase',
    'migrations',
    '20261230101313_webhook_destination_catalog_v1.sql',
  );

  const readMigration = () => fs.readFileSync(migrationPath, 'utf8').replace(/\r\n/g, '\n');

  function parseRegistry(sql) {
    const match = sql.match(
      /CREATE OR REPLACE FUNCTION public\.webhook_destination_ingress_surface_registry_v1\(\)[\s\S]*?AS \$registry_extension\$\s*SELECT \$registry_json\$([\s\S]*?)\$registry_json\$::jsonb;\s*\$registry_extension\$;/,
    );
    if (!match) throw new Error('webhook destination registry SQL wrapper is missing');
    const registry = JSON.parse(match[1]);
    if (!Array.isArray(registry)) throw new Error('webhook destination registry must be an array');
    return registry;
  }

  function validateRegistryEntries(registry) {
    const requiredKeys = [
      'backfill', 'classification', 'column', 'malformed_semantics', 'mode',
      'nested_path', 'null_semantics', 'policy_source', 'representation',
      'sanitizer', 'schema', 'surface_id', 'table', 'version', 'writer',
    ];
    for (const entry of registry) {
      if (Object.keys(entry).sort().join(',') !== requiredKeys.slice().sort().join(',')) {
        throw new Error('registry entry keys are incomplete');
      }
      if (entry.version !== 2) throw new Error('registry entry version is invalid');
    }
  }

  test('parses the SQL wrapper and validates every registry entry contract', () => {
    const sql = readMigration();
    const registry = parseRegistry(sql);
    expect(registry).toHaveLength(2);
    expect(new Set(registry.map((entry) => entry.surface_id)).size).toBe(registry.length);
    for (const entry of registry) {
      expect(Object.keys(entry).sort()).toEqual([
        'backfill', 'classification', 'column', 'malformed_semantics', 'mode',
        'nested_path', 'null_semantics', 'policy_source', 'representation',
        'sanitizer', 'schema', 'surface_id', 'table', 'version', 'writer',
      ]);
      expect(entry.version).toBe(2);
      expect(entry.nested_path).toEqual(expect.any(Array));
      for (const key of [
        'backfill', 'classification', 'column', 'malformed_semantics', 'mode',
        'null_semantics', 'policy_source', 'representation', 'sanitizer',
        'schema', 'surface_id', 'table', 'writer',
      ]) {
        expect(String(entry[key]).trim()).not.toBe('');
      }
      expect(entry.schema).toBe('public');
      expect(entry.table).toBe('webhook_destinations');
    }
    expect(sql).toContain('jsonb_array_length(v_registry) <> 2');
    expect(sql).toContain("entry->>'version' <> '2'");
  });

  test('rejects malformed outer wrappers and registry entries', () => {
    const sql = readMigration();
    expect(() => parseRegistry(sql.replace('$registry_extension$;', ';'))).toThrow(
      'webhook destination registry SQL wrapper is missing',
    );
    const registry = parseRegistry(sql);
    expect(() => validateRegistryEntries(registry.map((entry) => ({ ...entry, version: 1 })))).toThrow(
      'registry entry version is invalid',
    );
    expect(() => validateRegistryEntries(registry.map(({ writer, ...entry }) => entry))).toThrow(
      'registry entry keys are incomplete',
    );
  });

  test('keeps safe query URLs and fails closed on secret URL or header values', () => {
    const sql = readMigration();
    expect(sql).toContain('DROP TRIGGER IF EXISTS a00_webhook_destinations_ingress_redaction');
    expect(sql).not.toContain('CREATE TRIGGER a00_webhook_destinations_ingress_redaction');
    expect(sql).toContain('CREATE TRIGGER webhook_destinations_validate BEFORE INSERT OR UPDATE ON public.webhook_destinations');
    expect(sql).toContain('EXECUTE FUNCTION public.validate_webhook_destination_v1()');
    expect(sql).toContain('NEW.endpoint_url IS DISTINCT FROM public.redact_sensitive_url(NEW.endpoint_url)');
    expect(sql).toContain('NEW.headers IS DISTINCT FROM public.webhook_destination_safe_headers_v1(NEW.headers)');
    expect(sql).toContain("lower(v_auth_type) NOT IN ('api_key', 'bearer_token', 'oauth2', 'basic_auth')");
    expect(sql).toContain('v_auth_vault_id IS NULL');
    expect(sql).toContain("WHEN public.current_user_scope_type() = 'client' THEN public.current_user_org_id()");
    expect(sql).toContain('webhook_destination_client_auth_scope_denied');
    expect(sql).toContain('webhook_destination_client_endpoint_auth_scope_denied');
    expect(sql).toContain('FROM PUBLIC, anon, authenticated, service_role');
    expect(sql).toContain('UNIQUE (destination_id, idempotency_key)');
    expect(sql).toContain('WHERE destination_id = v_dest.id AND idempotency_key = p_idempotency_key');
    expect(sql).toContain('v_existing.event_key IS DISTINCT FROM v_sub.event_key');
  });

  test('installs contract timestamps, audit triggers, and least-privilege grants', () => {
    const sql = readMigration();
    expect(sql).toContain("SELECT * FROM public.apply_table_contracts('public')");
    expect(sql).toContain('SELECT * FROM public.ensure_audit_triggers()');
    expect(sql).toMatch(/webhook_event_schema_catalog.*FROM PUBLIC, anon, authenticated/);
    expect(sql).toContain('public.webhook_event_schema_catalog FROM PUBLIC, anon, authenticated');
    expect(sql).toContain('public.upsert_webhook_destination_v1(JSONB)');
    expect(sql).toContain('api.resolve_webhook_destinations_v1(UUID,UUID,TEXT)');
  });
});
