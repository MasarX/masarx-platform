const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const sourceRoot = path.resolve(__dirname, '..', '..');
const lintScript = path.join(sourceRoot, 'scripts', 'ops', 'objectives-lint.js');
let repoRoot;
let tmpRoot;
let baselineOriginal;

function escapeForRegex(input) {
  return String(input || '').replace(/\\/g, '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildChildEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key === 'NODE_OPTIONS' || key.startsWith('OBJECTIVES_')) {
      delete env[key];
    }
  }
  return { ...env, ...overrides };
}

function runLint(includePath, extraEnv = {}) {
  return spawnSync(process.execPath, [lintScript], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: buildChildEnv({
      OBJECTIVES_LINT_NOW: '2026-12-29',
      OBJECTIVES_LINT_INCLUDE: `^${escapeForRegex(includePath)}`,
      ...extraEnv,
    })
  });
}

function writeTmpSql(name, sql) {
  const caseId = `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const dir = path.join(tmpRoot, caseId);
  const file = path.join(dir, `${caseId}.sql`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, sql, 'utf8');
  return {
    dir,
    includePath: path.relative(repoRoot, file),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

describe('objectives-lint POLICY_MISSING', () => {
  beforeAll(() => {
    // Other suites discover live repository writers; keep all transient fixtures outside that tree.
    repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'objectives-policy-missing-'));
    tmpRoot = path.join(repoRoot, 'scripts', 'tmp', 'tests', 'objectives-policy-missing');
    for (const file of [
      'config/ci/objectives-lint-baseline.json',
      'supabase/migrations/202609060200_fieldops_reassignment_request_workflow_v1.sql',
      'supabase/migrations/20260909151000_private_table_contract_completion_v1.sql',
    ]) {
      const destination = path.join(repoRoot, file);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(path.join(sourceRoot, file), destination);
    }
    baselineOriginal = fs.readFileSync(path.join(repoRoot, 'config/ci/objectives-lint-baseline.json'), 'utf8');
  });

  afterEach(() => {
    fs.writeFileSync(path.join(repoRoot, 'config/ci/objectives-lint-baseline.json'), baselineOriginal, 'utf8');
  });

  afterAll(() => {
    if (repoRoot) fs.rmSync(repoRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  test('POLICY_MISSING fails on net-new findings by default', () => {
    const sql = `CREATE TABLE public.demo_p (id int);\nALTER TABLE public.demo_p ENABLE ROW LEVEL SECURITY;\n`;
    const tmp = writeTmpSql('policy-missing-default', sql);
    try {
      const res = runLint(tmp.includePath);
      expect(res.status).not.toBe(0);
      expect((res.stderr || res.stdout || '')).toMatch(/Policy Missing summary: baseline=0 net_new=1/);
    } finally {
      tmp.cleanup();
    }
  });

  test('POLICY_MISSING can run in warn mode for local triage', () => {
    const sql = `CREATE TABLE public.demo_p_warn (id int);\nALTER TABLE public.demo_p_warn ENABLE ROW LEVEL SECURITY;\n`;
    const tmp = writeTmpSql('policy-missing-warn', sql);
    try {
      const res = runLint(tmp.includePath, { OBJECTIVES_LINT_NET_NEW_MODE: 'warn' });
      expect(res.status).toBe(0);
      expect((res.stderr || res.stdout || '')).toMatch(/Policy Missing summary: baseline=0 net_new=1/);
    } finally {
      tmp.cleanup();
    }
  });

  test('POLICY_MISSING fails when enforced', () => {
    const sql = `CREATE TABLE public.demo_p2 (id int);\nALTER TABLE public.demo_p2 ENABLE ROW LEVEL SECURITY;\n`;
    const tmp = writeTmpSql('policy-missing-enforced', sql);
    try {
      const res = runLint(tmp.includePath, { OBJECTIVES_ENFORCE_POLICY_MISSING: '1' });
      expect(res.status).not.toBe(0);
      expect((res.stderr || res.stdout || '')).toMatch(/Policy Missing \(enforced\)/);
    } finally {
      tmp.cleanup();
    }
  });

  test('a valid unexpired baselined SQL finding is suppressed while an unbaselined one fails', () => {
    const baselined = writeTmpSql('policy-baselined', 'CREATE TABLE public.demo_baselined (id int);\nALTER TABLE public.demo_baselined ENABLE ROW LEVEL SECURITY;\n');
    const unbaselined = writeTmpSql('policy-unbaselined', 'CREATE TABLE public.demo_unbaselined (id int);\nALTER TABLE public.demo_unbaselined ENABLE ROW LEVEL SECURITY;\n');
    try {
      const baseline = JSON.parse(baselineOriginal);
      baseline.policy_missing = [{
        key: `${baselined.includePath}|public.demo_baselined`,
        expires_at: '2027-03-29',
        reason: 'temporary fixture',
      }];
      fs.writeFileSync(
        path.join(repoRoot, 'config/ci/objectives-lint-baseline.json'),
        `${JSON.stringify(baseline, null, 2)}\n`,
        'utf8',
      );
      const suppressed = runLint(baselined.includePath);
      expect(suppressed.status).toBe(0);
      expect(suppressed.stderr).toMatch(/Policy Missing summary: baseline=1 net_new=0/);

      const failed = runLint(unbaselined.includePath);
      expect(failed.status).not.toBe(0);
      expect(failed.stderr).toMatch(/Policy Missing summary: baseline=0 net_new=1/);
    } finally {
      baselined.cleanup();
      unbaselined.cleanup();
    }
  });

  test.each([
    ['drop before create', 'DROP TABLE IF EXISTS public.demo_drop;\nCREATE TABLE public.demo_drop (id int);\n'],
    ['commented security statements', '-- ALTER TABLE public.demo_comment ENABLE ROW LEVEL SECURITY;\n-- CREATE POLICY demo_comment_policy ON public.demo_comment;\nCREATE TABLE public.demo_comment (id int);\n'],
    ['net-new partition child', 'CREATE TABLE public.shipments_p99 PARTITION OF public.shipments FOR VALUES FROM (1) TO (2);\n'],
  ])('enforced checks fail for %s without explicit security', (_label, sql) => {
    const tmp = writeTmpSql(`enforced-${_label.replace(/\s+/g, '-')}`, sql);
    try {
      const result = runLint(tmp.includePath, {
        OBJECTIVES_ENFORCE_RLS_MISSING: '1',
        OBJECTIVES_ENFORCE_POLICY_MISSING: '1',
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/RLS Missing \(enforced\)/);
      expect(result.stderr).toMatch(/Policy Missing \(enforced\)/);
    } finally {
      tmp.cleanup();
    }
  });

  test.each([
    ['multiline', 'public.demo', 'public.demo', 'CREATE POLICY "demo access"\n  /* scope */ ON public.demo USING (true);'],
    ['qualified create', 'public.demo', 'demo', 'CREATE POLICY read_demo ON demo USING (true);'],
    ['unqualified create', 'demo', 'public.demo', 'CREATE POLICY read_demo ON public.demo USING (true);'],
    ['partial drop', 'demo', 'demo', `CREATE POLICY keep ON demo USING (true);
      CREATE POLICY discard ON demo USING (false);
      DROP POLICY IF EXISTS discard ON demo;`],
  ])('accepts protected tables with %s', (label, table, rlsTable, policies) => {
    const tmp = writeTmpSql(label, `CREATE TABLE ${table} (id int);
      ALTER TABLE ${rlsTable} ENABLE ROW LEVEL SECURITY;
      ${policies}`);
    try {
      const result = runLint(tmp.includePath, {
        OBJECTIVES_ENFORCE_RLS_MISSING: '1',
        OBJECTIVES_ENFORCE_POLICY_MISSING: '1',
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('no objective violations');
    } finally {
      tmp.cleanup();
    }
  });

  test('multiline drop removes the last policy even when table qualification differs', () => {
    const tmp = writeTmpSql('drop-last', `CREATE TABLE public.demo (id int);
      ALTER TABLE demo ENABLE ROW LEVEL SECURITY;
      CREATE POLICY read_demo ON public.demo USING (true); DROP POLICY read_demo
        ON demo;
      /* CREATE POLICY fake ON demo USING (true); */`);
    try {
      const result = runLint(tmp.includePath);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Policy Missing summary: baseline=0 net_new=1');
      expect(result.stderr).toContain('(public.demo)');
    } finally {
      tmp.cleanup();
    }
  });

  function scanHistory(migrations, selected) {
    const files = Object.keys(migrations).map((name) => `supabase/migrations/${name}.sql`);
    try {
      files.forEach((file, i) => fs.writeFileSync(path.join(repoRoot, file), Object.values(migrations)[i]));
      return runLint(`supabase/migrations/${selected}.sql`);
    } finally {
      for (const file of files) fs.rmSync(path.join(repoRoot, file), { force: true });
    }
  }

  test.each([
    ['202512261000_child', 0],
    ['202512281000_child', 1],
  ])('only partitions predating security hardening inherit parent protection (%s)', (child, expected) => {
    const result = scanHistory({
      [child]: 'CREATE TABLE public.child PARTITION OF parent DEFAULT;',
      '202601011000_secure': `ALTER TABLE public.parent ENABLE ROW LEVEL SECURITY;
        CREATE POLICY guard ON parent USING (true);`,
    }, child);
    expect(result.status).toBe(expected);
    expect(result.stderr).toContain(`RLS Missing summary: baseline=0 net_new=${expected}`);
    expect(result.stderr).toContain(`Policy Missing summary: baseline=0 net_new=${expected}`);
  });

  test('history retains a policy until the last named policy is dropped', () => {
    const migrations = {
      '202601011000_demo': 'CREATE TABLE demo (id int);',
      '202601021000_secure': `ALTER TABLE public.demo ENABLE ROW LEVEL SECURITY;
        CREATE POLICY keep ON public.demo USING (true);
        CREATE POLICY discard ON demo USING (false);`,
      '202601031000_partial': 'DROP POLICY IF EXISTS discard ON public.demo;',
    };
    const partial = scanHistory(migrations, '202601011000_demo');
    expect(partial.status).toBe(0);
    expect(partial.stderr).toContain('Policy Missing summary: baseline=0 net_new=0');
    migrations['202601041000_last'] = 'DROP POLICY keep ON demo;';
    const last = scanHistory(migrations, '202601011000_demo');
    expect(last.status).toBe(1);
    expect(last.stderr).toContain('Policy Missing summary: baseline=0 net_new=1');
  });

  test.each(['DROP TABLE IF EXISTS demo;', 'ALTER TABLE public.demo RENAME TO old_demo;'])(
    'retirement only covers older findings until recreation (%s)', (retire) => {
      const migrations = {
        '202601011000_create': 'CREATE TABLE public.demo (id int);',
        '202601021000_retire': retire,
      };
      const retired = scanHistory(migrations, '202601011000_create');
      expect(retired.status).toBe(0);
      expect(retired.stderr).toContain('RLS Missing summary: baseline=0 net_new=0');
      expect(retired.stderr).toContain('Policy Missing summary: baseline=0 net_new=0');
      migrations['202601031000_recreate'] = 'CREATE TABLE demo (id int);';
      for (const selected of ['202601011000_create', '202601031000_recreate']) {
        const recreated = scanHistory(migrations, selected);
        expect(recreated.status).toBe(1);
        expect(recreated.stderr).toContain('RLS Missing summary: baseline=0 net_new=1');
        expect(recreated.stderr).toContain('Policy Missing summary: baseline=0 net_new=1');
      }
    },
  );

  test('historical private reassignment table stays deny-only', () => {
    const creationRel = 'supabase/migrations/202609060200_fieldops_reassignment_request_workflow_v1.sql';
    const completionRel = 'supabase/migrations/20260909151000_private_table_contract_completion_v1.sql';
    const table = 'public.fieldops_reassignment_requests';
    const key = `${creationRel}|${table}`;
    const baseline = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config/ci/objectives-lint-baseline.json'), 'utf8'));
    const creation = fs.readFileSync(path.join(repoRoot, creationRel), 'utf8');
    const completion = fs.readFileSync(path.join(repoRoot, completionRel), 'utf8');
    expect(creationRel < completionRel).toBe(true);
    expect(baseline.policy_missing.filter((entry) => entry.key === key)).toHaveLength(0);
    expect(creation).toMatch(/CREATE TABLE public\.fieldops_reassignment_requests\s*\(/i);
    expect(creation).toMatch(/ALTER TABLE public\.fieldops_reassignment_requests ENABLE ROW LEVEL SECURITY/i);
    expect(creation).toMatch(/REVOKE ALL ON public\.fieldops_reassignment_requests FROM PUBLIC, anon, authenticated, service_role/i);
    expect(completion).toMatch(/CREATE POLICY fieldops_reassignment_requests_service_private\s+ON public\.fieldops_reassignment_requests\s+FOR ALL TO service_role USING \(FALSE\) WITH CHECK \(FALSE\)/i);
    const result = runLint(creationRel, {
      OBJECTIVES_ENFORCE_POLICY_MISSING: '0',
      OBJECTIVES_LINT_NET_NEW_MODE: 'error',
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toMatch(/Policy Missing summary: baseline=0 net_new=0/);
  });

  test('same-file rename clears findings only when the renamed target is later protected', () => {
    const migrations = {
      '202601011000_swap': `CREATE TABLE public.swap_new (id int);
        ALTER TABLE public.swap_new RENAME TO swap_live;`,
    };
    const unprotected = scanHistory(migrations, '202601011000_swap');
    expect(unprotected.status).toBe(1);
    expect(unprotected.stderr).toContain('RLS Missing summary: baseline=0 net_new=1');
    expect(unprotected.stderr).toContain('Policy Missing summary: baseline=0 net_new=1');

    migrations['202601021000_secure'] = `ALTER TABLE public.swap_live ENABLE ROW LEVEL SECURITY;
      CREATE POLICY swap_live_service_policy ON public.swap_live FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);`;
    const protectedResult = scanHistory(migrations, '202601011000_swap');
    expect(protectedResult.status).toBe(0);
    expect(protectedResult.stderr).toContain('RLS Missing summary: baseline=0 net_new=0');
    expect(protectedResult.stderr).toContain('Policy Missing summary: baseline=0 net_new=0');
  });
});
