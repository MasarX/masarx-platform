const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { findManagedMutations, scanFile, eventBaseSha } = require('../../../scripts/ops/ci/lint-supabase-managed-grants');
const rules = require('../../../config/ci/supabase-managed-grants.json');

test.each([
  'GRANT USAGE ON SCHEMA auth TO custom_role;',
  'REVOKE EXECUTE ON FUNCTION auth.uid() FROM PUBLIC;',
  'ALTER TABLE storage.objects OWNER TO postgres;',
  'ALTER TABLE ONLY auth.users ADD COLUMN x int;',
  'DROP SCHEMA vault CASCADE;',
  'DROP FUNCTION auth.uid();',
  'CREATE OR REPLACE FUNCTION "auth"."x"() RETURNS int AS $$SELECT 1$$ LANGUAGE sql;',
  'COMMENT ON FUNCTION vault.x() IS \'x\';',
  'CREATE POLICY x ON realtime.messages USING(true);',
  'CREATE TRIGGER x BEFORE INSERT ON supabase_functions.hooks EXECUTE FUNCTION public.x();',
  'CREATE INDEX x ON net.http_request_queue(id);',
  'ALTER DEFAULT PRIVILEGES FOR ROLE supabase_auth_admin GRANT SELECT ON TABLES TO postgres;',
  'ALTER DEFAULT PRIVILEGES IN SCHEMA extensions GRANT EXECUTE ON FUNCTIONS TO PUBLIC;',
  'CREATE SCHEMA app AUTHORIZATION supabase_admin;',
  'ALTER FUNCTION public.x() OWNER TO supabase_auth_admin;',
  'ALTER ROLE supabase_storage_admin BYPASSRLS;',
  'CREATE ROLE supabase_fake SUPERUSER;',
  'DROP ROLE supabase_auth_admin;',
  "EXECUTE 'GRANT USAGE ON SCHEMA ' || quote_ident(target_schema) || ' TO custom_role';",
  "EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT SELECT ON TABLES TO anon',schema_name);",
  'GRANT supabase_admin TO postgres;',
  'GRANT ordinary_role, supabase_admin TO postgres;',
  'ALTER DEFAULT PRIVILEGES FOR ROLE postgres, supabase_admin GRANT SELECT ON TABLES TO anon;',
  'REVOKE supabase_admin FROM postgres;',
  'COMMENT ON ROLE supabase_admin IS \'x\';',
  'SET LOCAL ROLE supabase_auth_admin;',
  'CREATE EXTENSION IF NOT EXISTS supabase_vault;',
  "EXECUTE format('GRANT USAGE ON SCHEMA %I TO custom_role','auth');",
  "EXECUTE format('ALTER FUNCTION %s OWNER TO custom_role',target);",
  'GRANT USAGE ON SCHEMA public, graphql, vault TO custom_role;',
])('blocks managed mutation or unresolved dynamic authority: %s', source => {
  expect(findManagedMutations(source).length).toBeGreaterThan(0);
});

test.each([
  'SELECT auth.uid(),auth.jwt();',
  'CREATE FUNCTION public.x() RETURNS uuid LANGUAGE sql AS $$SELECT auth.uid()$$;',
  'CREATE VIEW public.own_objects AS SELECT * FROM storage.objects;',
  'GRANT EXECUTE ON FUNCTION public.x() TO authenticated;',
  'CREATE TABLE public.rows(id uuid REFERENCES auth.users(id));',
  '-- GRANT USAGE ON SCHEMA auth TO custom_role;\nSELECT 1;',
  '/* outer /* GRANT USAGE ON SCHEMA auth TO custom_role; */ still a comment */ SELECT 1;',
])('allows reads/application-owned DDL and ignores real comments: %s', source => {
  expect(findManagedMutations(source)).toEqual([]);
});

test('allowlist and historical baseline are exact-content bound with a mandatory review reason', () => {
  const file = 'supabase/migrations/20990101000000_reviewed.sql';
  const source = 'GRANT USAGE ON SCHEMA auth TO custom_role;';
  const sha256 = crypto.createHash('sha256').update(source).digest('hex');
  const scoped = { ...rules, baseline: { reason: 'unchanged dev history', files: {} }, allowlist: [{ file, sha256, reason: 'Controlled test of an explicit reviewed exception.' }] };
  expect(scanFile(file, source, scoped).allowed).toBe(true);
  expect(scanFile(file, source + '\nREVOKE ALL ON storage.objects FROM anon;', scoped).allowed).toBe(false);
  expect(scanFile(file, source, { ...scoped, allowlist: [{ file, sha256, reason: '' }] }).allowed).toBe(false);
  expect(scanFile(file, source, { ...scoped, allowlist: [], baseline: { ...scoped.baseline, files: { [file]: sha256 } } }).allowed).toBe(true);
});

test('the hosted lint lane includes both database guards', () => {
  const root = path.resolve(__dirname, '../../..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  expect(pkg.scripts['lint:db:managed-grants']).toBe('node scripts/ops/ci/lint-supabase-managed-grants.js');
  expect(pkg.scripts['lint:db:fixtures']).toBe('node scripts/ops/ci/migration-fixture-guard.js');
  const lane = fs.readFileSync(path.join(root, 'scripts/ci-hosted/tasks.cjs'), 'utf8');
  expect(lane).toContain("npmScript('lint:db:fixtures')");
  expect(lane).toContain("npmScript('lint:db:managed-grants')");
});


test('General mode resolves the proven PR base with the shared resolver contract', () => {
  const resolveBaseRef = jest.fn(() => 'base-sha');
  const listChangedActiveMigrations = jest.fn(() => []);
  const oldEventPath = process.env.GITHUB_EVENT_PATH;
  const oldPin = process.env.LOCAL_GATE_BASE_SHA;
  delete process.env.GITHUB_EVENT_PATH;
  delete process.env.LOCAL_GATE_BASE_SHA;
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  try {
    jest.isolateModules(() => {
      jest.doMock('../../../scripts/ops/ci/changed-migrations-regex', () => ({ resolveBaseRef }));
      jest.doMock('../../../scripts/ops/ci/migration-fixture-guard', () => ({ listChangedActiveMigrations }));
      const { main } = require('../../../scripts/ops/ci/lint-supabase-managed-grants');
      main([]);
      expect(resolveBaseRef).toHaveBeenCalledWith({});
      expect(listChangedActiveMigrations).toHaveBeenCalledWith({ baseRef: 'base-sha' });

      process.env.LOCAL_GATE_BASE_SHA = 'b'.repeat(40);
      process.env.GITHUB_EVENT_PATH = path.join(__dirname, 'unused-pr-event.json');
      resolveBaseRef.mockReturnValue(process.env.LOCAL_GATE_BASE_SHA);
      main([]);
      expect(resolveBaseRef).toHaveBeenLastCalledWith({});
      expect(listChangedActiveMigrations).toHaveBeenLastCalledWith({ baseRef: 'b'.repeat(40) });
      resolveBaseRef.mockReturnValue('');
      expect(() => main([])).toThrow('proven PR/base ref is required');
    });
  } finally {
    log.mockRestore();
    if (oldEventPath === undefined) delete process.env.GITHUB_EVENT_PATH;
    else process.env.GITHUB_EVENT_PATH = oldEventPath;
    if (oldPin === undefined) delete process.env.LOCAL_GATE_BASE_SHA;
    else process.env.LOCAL_GATE_BASE_SHA = oldPin;
    jest.dontMock('../../../scripts/ops/ci/changed-migrations-regex');
    jest.dontMock('../../../scripts/ops/ci/migration-fixture-guard');
  }
});


test.each([
  { pull_request: { base: { sha: 'a'.repeat(40) } } },
  { merge_group: { base_sha: 'a'.repeat(40) } },
  { inputs: { base_sha: 'a'.repeat(40) } },
])('uses exact PR, merge-group and manual event bases without requiring origin refs (case %#)', event => {
  expect(eventBaseSha(event)).toBe('a'.repeat(40));
});

test('rejects malformed event base identity and leaves local-gate fallback available only when absent', () => {
  expect(eventBaseSha({})).toBe('');
  expect(() => eventBaseSha({ merge_group: { base_sha: 'dev' } })).toThrow('Invalid exact base SHA');
});

const catalogApplyFunction = `CREATE FUNCTION pg_temp.apply_example() RETURNS int LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE pg_get_functiondef('public.example()'::regprocedure);
  RETURN 1;
END;
$$;`;

test.each([
  {
    name: 'allows static function SQL and catalog verification',
    source: `CREATE OR REPLACE FUNCTION public.example() RETURNS int LANGUAGE sql AS $$SELECT 1$$;
REVOKE ALL ON FUNCTION public.example() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.example() TO authenticated;
DO $$BEGIN
  PERFORM pg_get_functiondef('public.example()'::regprocedure);
  -- EXECUTE pg_get_functiondef('public.example()'::regprocedure);
  EXECUTE 'SELECT 1';
END$$;`,
    lines: [],
  },
  {
    name: 'rejects computed execution of catalog definitions',
    source: `DO $patch$
DECLARE definition text := pg_catalog.pg_get_functiondef('public.example()'::regprocedure);
BEGIN
  EXECUTE replace(definition, 'SELECT 1', 'SELECT 2');
END $patch$;
DO $$
DECLARE definition text;
BEGIN
  SELECT prosrc INTO definition FROM pg_catalog."pg_proc" LIMIT 1;
  EXECUTE definition;
  EXECUTE pg_get_viewdef('public.example_view'::regclass);
END $$;`,
    lines: [4, 10, 11],
  },
  {
    name: 'allows static replacement of a runtime metrics function',
    source: `CREATE OR REPLACE FUNCTION public.example_metrics(p_table text)
RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE
  column_name_to_count text;
  metric bigint;
BEGIN
  SELECT column_name INTO column_name_to_count FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = p_table LIMIT 1;
  EXECUTE format('SELECT count(%I) FROM public.%I', column_name_to_count, p_table) INTO metric;
  RETURN metric;
END;
$$;
REVOKE ALL ON FUNCTION public.example_metrics(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.example_metrics(text) TO authenticated;`,
    lines: [],
  },
  {
    name: 'rejects catalog execution in DO with a quoted language before or after the body',
    source: `DO LANGUAGE 'plpgsql' $$
BEGIN
  EXECUTE pg_get_functiondef('public.example()'::regprocedure);
END;
$$;
DO $$
BEGIN
  EXECUTE pg_get_functiondef('public.example()'::regprocedure);
END;
$$ LANGUAGE 'plpgsql';`,
    lines: [3, 8],
  },
  {
    name: 'rejects a same-file function with a quoted language when selected',
    source: `CREATE FUNCTION pg_temp.apply_example() RETURNS void LANGUAGE 'plpgsql' AS $$
BEGIN
  EXECUTE pg_get_functiondef('public.example()'::regprocedure);
END;
$$;
SELECT pg_temp.apply_example();`,
    lines: [3],
  },
  {
    name: 'rejects direct PERFORM and CALL of same-file routines',
    source: `CREATE FUNCTION pg_temp.apply_example() RETURNS void AS $$
BEGIN
  EXECUTE pg_get_functiondef('public.example()'::regprocedure);
END;
$$ LANGUAGE plpgsql;
CREATE PROCEDURE pg_temp.apply_example_procedure() AS $$
BEGIN
  EXECUTE pg_get_functiondef('public.example()'::regprocedure);
END;
$$ LANGUAGE plpgsql;
DO $$BEGIN
  PERFORM pg_temp.apply_example();
END;$$;
CALL pg_temp.apply_example_procedure();`,
    lines: [3, 8],
  },
  ...[
    ['declared directly', catalogApplyFunction],
    ['declared by dollar-quoted EXECUTE', 'EXECUTE $ddl$' + catalogApplyFunction + '$ddl$;'],
    ['declared by single-quoted EXECUTE', "EXECUTE '" + catalogApplyFunction.replaceAll("'", "''") + "';"],
    ['declared by EXECUTE format with a schema placeholder',
      `EXECUTE format($ddl$${catalogApplyFunction.replace('pg_temp.', '%I.')}$ddl$, 'pg_temp');`,
      'CREATE FUNCTION %I.apply_example'],
    ['declared by EXECUTE format without placeholders', `EXECUTE format($ddl$${catalogApplyFunction}$ddl$);`],
  ].flatMap(([shape, definition, dynamicTarget]) => [
    ['called inside the block', 'PERFORM pg_temp.apply_example();', '', [5]],
    ['called after the block', '', 'SELECT pg_temp.apply_example();', [5]],
    ['left uncalled', '', '', []],
  ].map(([timing, inside, after, lines]) => ({
    name: `checks a helper ${shape} in DO and ${timing}`,
    source: `DO $block$
BEGIN
  IF true THEN ${definition} END IF;
  ${inside}
END $block$;
${after}`,
    lines,
    dynamicTarget,
  }))),
  {
    name: 'rejects catalog execution in a called helper created inside another function',
    source: `CREATE FUNCTION pg_temp.make_fixture() RETURNS void LANGUAGE plpgsql AS $outer$
BEGIN
  ${catalogApplyFunction}
END; $outer$;
SELECT pg_temp.make_fixture();
SELECT pg_temp.apply_example();`,
    lines: [5],
  },
  {
    name: 'rejects a transitive call to a same-file function',
    source: `${catalogApplyFunction}
CREATE FUNCTION pg_temp.apply_group() RETURNS int LANGUAGE plpgsql AS $$
BEGIN
  RETURN pg_temp.apply_example();
END;
$$;
SELECT PG_TEMP."apply_group"();`,
    lines: [3],
  },
  {
    name: 'rejects a same-file call through an inline SQL function',
    source: `${catalogApplyFunction}
CREATE FUNCTION pg_temp.apply_group() RETURNS int
BEGIN ATOMIC
  SELECT 1;
  SELECT pg_temp.apply_example();
END;
SELECT pg_temp.apply_group();`,
    lines: [3],
  },
  {
    name: 'allows a same-file call inside an uninvoked function body',
    source: `${catalogApplyFunction}
CREATE FUNCTION pg_temp.apply_later() RETURNS int
BEGIN ATOMIC
  SELECT 1;
  SELECT pg_temp.apply_example();
END;`,
    lines: [],
  },
  ...[
    'WITH x AS (SELECT pg_temp.apply_example()) SELECT 1;',
    'INSERT INTO example SELECT pg_temp.apply_example();',
    'VALUES (pg_temp.apply_example());',
    '(SELECT pg_temp.apply_example());',
    'CREATE TEMP TABLE example AS SELECT pg_temp.apply_example();',
  ].map(statement => ({
    name: `rejects a same-file call in ${statement}`,
    source: `${catalogApplyFunction}\n${statement}`,
    lines: [3],
  })),
  {
    name: 'rejects computed execution of a catalog SQL body',
    source: `DO $$BEGIN
  EXECUTE pg_catalog.pg_get_function_sqlbody('public.example()'::regprocedure);
END;$$;`,
    lines: [2],
  },
  {
    name: 'rejects a catalog definition passed directly to a same-file helper',
    source: `CREATE FUNCTION pg_temp.run_fixture(command text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE command;
END;$$;
SELECT pg_temp.run_fixture(pg_get_functiondef('public.example()'::regprocedure));`,
    lines: [3],
  },
  {
    name: 'permits a catalog read outside the invoked helper arguments',
    source: `CREATE FUNCTION pg_temp.run_fixture(command text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE command;
END;$$;
SELECT pg_get_functiondef('public.example()'::regprocedure), pg_temp.run_fixture('SELECT 1');`,
    lines: [],
  },
  ...[
    'pg_temp.apply_example(language text) RETURNS int',
    'pg_temp.apply_example() RETURNS TABLE(language text)',
  ].map(signature => ({
    name: `rejects a same-file call when ${signature} names a parameter or column language`,
    source: `CREATE FUNCTION ${signature} LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE pg_get_functiondef('public.example()'::regprocedure);
END;
$$;
SELECT * FROM pg_temp.apply_example(${signature.startsWith('pg_temp.apply_example(language') ? "'x'" : ''});`,
    lines: [3],
  })),
  ...['routine_definition FROM routines', 'view_definition FROM views'].map(read => ({
    name: `rejects computed execution of an unqualified information_schema ${read.split(' ')[0]}`,
    source: `SET search_path = information_schema, pg_catalog;
DO $$
DECLARE definition text;
BEGIN
  SELECT ${read} LIMIT 1 INTO definition;
  EXECUTE definition;
END $$;`,
    lines: [6],
  })),
])('$name in a changed migration', ({ source, lines, dynamicTarget }) => {
  const file = 'supabase/migrations/20990101000000_example.sql';
  const absoluteFile = path.resolve(__dirname, '../../..', file);
  const originalRead = fs.readFileSync;
  const read = jest.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) => (
    target === absoluteFile ? source : originalRead(target, ...args)
  ));
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  try {
    jest.isolateModules(() => {
      jest.doMock('../../../scripts/ops/ci/migration-fixture-guard', () => ({
        listChangedActiveMigrations: () => [file],
      }));
      const { main } = require('../../../scripts/ops/ci/lint-supabase-managed-grants');
      if (lines.length === 0 && !dynamicTarget) {
        expect(() => main(['--base', 'test-base'])).not.toThrow();
      } else {
        const expected = lines.map(line => `${file}:${line}: static-function-migration: use static CREATE OR REPLACE FUNCTION and explicit grants. Catalog-derived EXECUTE is forbidden (docs/product/standards/backend/migrations.md#masarx-migration-rules).`);
        if (dynamicTarget) expected.unshift(`${file}:3: unresolved-dynamic-target: ${dynamicTarget}`);
        expect(() => main(['--base', 'test-base'])).toThrow(expected.join('\n'));
      }
    });
  } finally {
    read.mockRestore();
    log.mockRestore();
    jest.dontMock('../../../scripts/ops/ci/migration-fixture-guard');
  }
});
