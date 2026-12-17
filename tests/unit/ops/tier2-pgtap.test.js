'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const {
  GLOBAL_INVARIANT_FILES,
  PGTAP_DIR,
  selectTier2Pgtap,
  resolvePushSelection,
  parseSelectedFiles,
  tier2Deadline,
  writeGithubOutput,
  readExistingPgtapFiles,
} = require('../../../scripts/ci-hosted/tier2-pgtap.cjs');

const REPO_ROOT = path.resolve(__dirname, '../../..');

describe('Tier 2 targeted pgTAP selector', () => {
  const existingFiles = readExistingPgtapFiles(REPO_ROOT);

  test('every global invariant file exists on disk under supabase/tests/pgtap/ and has a fast recorded timing', () => {
    const { seconds } = require('../../../scripts/ci-hosted/pgtap-timings.json');
    expect(GLOBAL_INVARIANT_FILES).toContain('0zz_ui_read_scope_failclosed_v1.sql');
    let totalSeconds = 0;
    for (const file of GLOBAL_INVARIANT_FILES) {
      const fullPath = path.join(REPO_ROOT, PGTAP_DIR, file);
      expect(fs.existsSync(fullPath)).toBe(true);
      expect(existingFiles.has(file)).toBe(true);
      expect(typeof seconds[file]).toBe('number');
      expect(seconds[file]).toBeGreaterThan(0);
      totalSeconds += seconds[file];
    }
    expect(totalSeconds).toBeLessThan(30);
  });

  test('skips cleanly on non-DB pushes (run=false, files=[])', () => {
    const result = selectTier2Pgtap([
      ['M', 'README.md'],
      ['A', 'apps/console-v2/src/pages/Home.tsx'],
      ['M', 'DELIVERY.md'],
      ['M', 'tests/unit/ops/hosted-workflow-budget.test.js'],
    ], { existingFiles });

    expect(result).toMatchObject({
      run: false,
      files: [],
      reason: 'no-db-changes',
      migrationChanged: false,
      runnerChanged: false,
      changedPgtap: [],
    });
  });

  test('runs exact added/modified pgTAP files and ignores deleted or non-SQL pgTAP entries', () => {
    const added = '0zz_internal_visibility_rows_by_role_v1.sql';
    const modified = '003_verify_rls_policies.sql';
    const result = selectTier2Pgtap([
      ['A', `supabase/tests/pgtap/${added}`],
      ['M', `supabase/tests/pgtap/${modified}`],
      ['D', 'supabase/tests/pgtap/0zz_ui_read_scope_failclosed_v1.sql'],
      ['M', 'supabase/tests/pgtap/.pgtap-skip.json'],
      ['A', 'supabase/tests/pgtap/nested/ignored.sql'],
      ['M', 'apps/portal/app/page.tsx'],
    ], { existingFiles });

    expect(result.run).toBe(true);
    expect(result.files).toEqual([modified, added].sort());
    expect(result.migrationChanged).toBe(false);
    expect(result.runnerChanged).toBe(false);
    expect(result.reason).toBe('pgtap-tests');
  });

  test('skips when only a deleted pgTAP file is in the diff', () => {
    const result = selectTier2Pgtap([
      ['D', 'supabase/tests/pgtap/003_verify_rls_policies.sql'],
    ], { existingFiles });

    expect(result.run).toBe(false);
    expect(result.files).toEqual([]);
  });

  test('runs global invariants (including 0zz_ui_read_scope_failclosed_v1.sql) plus changed pgTAP files on migration changes', () => {
    const extra = '0zz_internal_visibility_rows_by_role_v1.sql';
    const result = selectTier2Pgtap([
      ['A', 'supabase/migrations/20261217060000_example.sql'],
      ['M', `supabase/tests/pgtap/${extra}`],
      ['M', 'supabase/tests/pgtap/0zz_ui_read_scope_failclosed_v1.sql'],
    ], { existingFiles });

    expect(result.run).toBe(true);
    expect(result.migrationChanged).toBe(true);
    expect(result.reason).toBe('migrations+pgtap-tests');
    expect(result.files).toContain('0zz_ui_read_scope_failclosed_v1.sql');
    expect(result.files).toContain(extra);
    for (const invariant of GLOBAL_INVARIANT_FILES) {
      expect(result.files).toContain(invariant);
    }
    // Deduplicated and sorted
    expect(new Set(result.files).size).toBe(result.files.length);
    expect(result.files).toEqual([...result.files].sort());
  });

  test.each([
    'scripts/ci-hosted/pgtap.cjs',
    'scripts/ci-hosted/tier2-pgtap.cjs',
    'scripts/ci-hosted/db-ephemeral.cjs',
  ])('runs global invariants when pgTAP runner helper %s changes', runnerPath => {
    const result = selectTier2Pgtap([['M', runnerPath]], { existingFiles });
    expect(result.run).toBe(true);
    expect(result.runnerChanged).toBe(true);
    expect(result.files).toEqual([...GLOBAL_INVARIANT_FILES].sort());
  });

  test.each([
    ['empty', ''],
    ['zero SHA', '0'.repeat(40)],
    ['malformed SHA', 'not-a-sha'],
  ])('fails closed to global invariants when before SHA is %s', async (_label, before) => {
    const headSha = 'a'.repeat(40);
    const read = args => {
      if (args[0] === 'rev-parse') return `${headSha}\n`;
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    };
    const result = await resolvePushSelection({
      before,
      read,
      existingFiles,
      lastCompletedSha: null,
    });

    expect(result.run).toBe(true);
    expect(result.baseSource).toBe('fallback');
    expect(result.reason).toBe('missing-or-zero-before-sha');
    expect(result.files).toEqual([...GLOBAL_INVARIANT_FILES].sort());
    expect(result.files).toContain('0zz_ui_read_scope_failclosed_v1.sql');
  });

  test('fails closed to global invariants when before SHA is unreachable', async () => {
    const headSha = 'b'.repeat(40);
    const missingBefore = 'c'.repeat(40);
    const read = args => {
      if (args[0] === 'rev-parse' && args[1] === '--verify') return `${headSha}\n`;
      if (args[0] === 'rev-parse' && args[1] === '--is-shallow-repository') return 'false\n';
      if (args[0] === 'cat-file') throw new Error('missing commit');
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    };
    const result = await resolvePushSelection({
      before: missingBefore,
      read,
      existingFiles,
      lastCompletedSha: null,
    });

    expect(result.run).toBe(true);
    expect(result.baseSource).toBe('fallback');
    expect(result.reason).toBe('unreachable-before-sha');
    expect(result.files).toEqual([...GLOBAL_INVARIANT_FILES].sort());
  });

  test('widens span across cancelled runs using last completed main-fast-guard SHA in a real git repo', async () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'tier2-pgtap-span-'));
    const git = args => execFileSync('git', [
      '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', ...args,
    ], { cwd: fixture, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const commitFile = (relPath, content, message) => {
      const target = path.join(fixture, relPath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
      git(['add', '--', relPath]);
      git(['commit', '-qm', message]);
      return git(['rev-parse', 'HEAD']).trim();
    };
    try {
      git(['init', '-q', '-b', 'main']);
      for (const file of GLOBAL_INVARIANT_FILES) {
        fs.mkdirSync(path.join(fixture, PGTAP_DIR), { recursive: true });
        fs.writeFileSync(path.join(fixture, PGTAP_DIR, file), 'BEGIN; SELECT plan(1); SELECT ok(true); ROLLBACK;\n');
      }
      git(['add', '.']);
      git(['commit', '-qm', 'base']);
      const lastCompleted = git(['rev-parse', 'HEAD']).trim();

      // Commit A touches a migration (its guard run gets cancelled by commit B).
      const commitA = commitFile('supabase/migrations/20261217060000_added.sql', 'SELECT 1;\n', 'add migration');
      // Commit B only edits a doc file (github.event.before = commitA).
      commitFile('README.md', '# Updated\n', 'docs only');

      // Without cancelled-run awareness, before=commitA..HEAD sees only README.md.
      const narrow = await resolvePushSelection({
        before: commitA,
        read: git,
        existingFiles: readExistingPgtapFiles(fixture),
        lastCompletedSha: null,
      });
      expect(narrow.run).toBe(false);

      // With lastCompleted from the previous completed main-fast-guard run, commitA's migration is caught.
      const widened = await resolvePushSelection({
        before: commitA,
        read: git,
        existingFiles: readExistingPgtapFiles(fixture),
        lastCompletedSha: lastCompleted,
      });
      expect(widened.run).toBe(true);
      expect(widened.baseSource).toBe('last-completed-run');
      expect(widened.migrationChanged).toBe(true);
      expect(widened.files).toEqual([...GLOBAL_INVARIANT_FILES].sort());
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  test('CLI select subcommand writes GITHUB_OUTPUT without requiring node_modules', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tier2-pgtap-cli-'));
    const output = path.join(temp, 'github-output');
    try {
      const result = spawnSync(process.execPath, [
        path.join(REPO_ROOT, 'scripts/ci-hosted/tier2-pgtap.cjs'),
        'select',
        '0'.repeat(40),
      ], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_TOKEN: '' },
      });
      expect(result.status).toBe(0);
      const written = Object.fromEntries(
        fs.readFileSync(output, 'utf8').trim().split('\n').map(line => {
          const idx = line.indexOf('=');
          return [line.slice(0, idx), line.slice(idx + 1)];
        }),
      );
      expect(written.run).toBe('true');
      expect(written.reason).toBe('missing-or-zero-before-sha');
      expect(written.files.split(',')).toEqual([...GLOBAL_INVARIANT_FILES].sort());
      expect(Number(written.count)).toBe(GLOBAL_INVARIANT_FILES.length);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  test('parseSelectedFiles validates PGTAP_ONLY_FILES strictly and tier2Deadline bounds execution', () => {
    expect(parseSelectedFiles('0zz_ui_read_scope_failclosed_v1.sql, 003_verify_rls_policies.sql', existingFiles))
      .toEqual(['003_verify_rls_policies.sql', '0zz_ui_read_scope_failclosed_v1.sql']);
    expect(() => parseSelectedFiles('', existingFiles)).toThrow(/at least one/);
    expect(() => parseSelectedFiles('../outside.sql', existingFiles)).toThrow(/Invalid pgTAP filename/);
    expect(() => parseSelectedFiles('does_not_exist_999.sql', existingFiles)).toThrow(/Missing pgTAP file/);

    const startedAt = 1_800_000_000_000;
    expect(tier2Deadline(startedAt, String(Math.floor(startedAt / 1000) - 60), 10))
      .toBe(startedAt - 60_000 + 10 * 60_000 - 60_000);
    expect(tier2Deadline(startedAt, 'invalid', 10))
      .toBe(startedAt + 10 * 60_000 - 60_000);

    const out = writeGithubOutput({ run: false, files: [], reason: 'no-db-changes' }, '');
    expect(out).toBe('run=false\nfiles=\ncount=0\nreason=no-db-changes');
  });
});
