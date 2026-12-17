'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const {
  GLOBAL_INVARIANT_FILES,
  PGTAP_DIR,
  RUNNER_PATHS,
  QUALIFYING_RUN_CONCLUSIONS,
  selectTier2Pgtap,
  ensureReachableCommit,
  resolvePushSelection,
  fetchLastCompletedMainGuardSha,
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

  test('every RUNNER_PATHS entry exists on disk and triggers global invariants when modified', () => {
    const expectedRunnerPaths = [
      'scripts/ci-hosted/pgtap.cjs',
      'scripts/ci-hosted/tier2-pgtap.cjs',
      'scripts/ci-hosted/db-ephemeral.cjs',
      'scripts/ci-hosted/backend.cjs',
      'scripts/ci-hosted/images.cjs',
      'scripts/ci-hosted/partition-lookback.sql',
      'scripts/tests/run-pgtap-cloud.js',
      'config/ci/hosted-supabase-images.json',
      'supabase/config.toml',
    ];
    for (const expectedPath of expectedRunnerPaths) {
      expect(RUNNER_PATHS.has(expectedPath)).toBe(true);
    }
    for (const runnerPath of RUNNER_PATHS) {
      expect(fs.existsSync(path.join(REPO_ROOT, runnerPath))).toBe(true);
      const result = selectTier2Pgtap([['M', runnerPath]], { existingFiles });
      expect(result.run).toBe(true);
      expect(result.runnerChanged).toBe(true);
      expect(result.reason).toBe('pgtap-runner');
      expect(result.files).toEqual([...GLOBAL_INVARIANT_FILES].sort());
    }
  });

  test('unresolvable-head-sha fails closed with explicit null SHAs and fallback baseSource', async () => {
    const read = () => {
      throw new Error('fatal: Needed a single revision');
    };
    const result = await resolvePushSelection({
      before: 'a'.repeat(40),
      read,
      existingFiles,
      lastCompletedSha: null,
    });

    expect(result).toMatchObject({
      run: true,
      reason: 'unresolvable-head-sha',
      baseSha: null,
      headSha: null,
      baseSource: 'fallback',
    });
    expect(result.files).toEqual([...GLOBAL_INVARIANT_FILES].sort());
  });

  test('ensureReachableCommit deepens shallow history without a dead --depth=1 base fetch', () => {
    const headSha = 'a'.repeat(40);
    const targetSha = 'b'.repeat(40);
    const calls = [];
    const read = args => {
      calls.push(args);
      if (args[0] === 'cat-file') throw new Error('missing commit');
      if (args[0] === 'rev-parse' && args[1] === '--is-shallow-repository') return 'true\n';
      if (args[0] === 'fetch') return '';
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    };

    expect(ensureReachableCommit(targetSha, headSha, read)).toBe(false);
    const fetchCalls = calls.filter(args => args[0] === 'fetch');
    expect(fetchCalls).toEqual([
      ['fetch', '--no-tags', '--filter=blob:none', '--deepen=50', 'origin', headSha],
    ]);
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
        env: {
          ...process.env,
          GITHUB_ACTIONS: '',
          GITHUB_OUTPUT: output,
          GITHUB_TOKEN: '',
          GITHUB_REPOSITORY: '',
        },
      });
      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain('base=undefined');
      expect(result.stdout).toContain('base=fallback');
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

  describe('fail-closed Actions lookup and conclusion filtering', () => {
    let fixture;
    let fixtureGit;
    let fixtureFiles;
    let lastCompleted;
    let commitA;
    let headSha;

    const ciEnv = {
      GITHUB_ACTIONS: 'true',
      GITHUB_TOKEN: 'synthetic-token',
      GITHUB_REPOSITORY: 'MasarX/masarx-platform',
      GITHUB_RUN_ID: '999999',
      GITHUB_API_URL: 'https://api.github.example.invalid',
    };

    const jsonResponse = (body, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });

    beforeAll(() => {
      fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'tier2-pgtap-lookup-'));
      fixtureGit = args => execFileSync('git', [
        '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', ...args,
      ], { cwd: fixture, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      const commitFile = (relPath, content, message) => {
        const target = path.join(fixture, relPath);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
        fixtureGit(['add', '--', relPath]);
        fixtureGit(['commit', '-qm', message]);
        return fixtureGit(['rev-parse', 'HEAD']).trim();
      };

      fixtureGit(['init', '-q', '-b', 'main']);
      fs.mkdirSync(path.join(fixture, PGTAP_DIR), { recursive: true });
      for (const file of GLOBAL_INVARIANT_FILES) {
        fs.writeFileSync(path.join(fixture, PGTAP_DIR, file), 'BEGIN; SELECT plan(1); SELECT ok(true); ROLLBACK;\n');
      }
      fixtureGit(['add', '.']);
      fixtureGit(['commit', '-qm', 'base']);
      lastCompleted = fixtureGit(['rev-parse', 'HEAD']).trim();

      // Commit A modifies a migration; Commit B (HEAD) only edits README.md.
      commitA = commitFile('supabase/migrations/20261217060000_added.sql', 'SELECT 1;\n', 'add migration');
      headSha = commitFile('README.md', '# Docs tweak\n', 'docs only');
      fixtureFiles = readExistingPgtapFiles(fixture);
    });

    afterAll(() => {
      if (fixture) fs.rmSync(fixture, { recursive: true, force: true });
    });

    test.each([503, 429, 403])('HTTP %d fails closed to global invariants', async status => {
      const fetchImpl = async () => jsonResponse({ message: 'unavailable' }, status);
      const lookup = await fetchLastCompletedMainGuardSha({ env: ciEnv, fetchImpl, headSha });
      expect(lookup).toEqual({ status: 'error', reason: `http-${status}` });

      const result = await resolvePushSelection({
        before: commitA,
        env: ciEnv,
        read: fixtureGit,
        existingFiles: fixtureFiles,
        fetchImpl,
      });
      expect(result).toMatchObject({
        run: true,
        reason: 'actions-lookup-failed',
        baseSha: null,
        headSha,
        baseSource: 'fallback',
      });
      expect(result.files).toEqual([...GLOBAL_INVARIANT_FILES].sort());
    });

    test.each([
      ['network error', Object.assign(new Error('ECONNRESET'), { name: 'Error' }), 'network-error'],
      ['AbortError', Object.assign(new Error('aborted'), { name: 'AbortError' }), 'request-timeout'],
      ['TimeoutError', Object.assign(new Error('timed out'), { name: 'TimeoutError' }), 'request-timeout'],
    ])('%s fails closed to global invariants', async (_label, err, expectedReason) => {
      const fetchImpl = async () => { throw err; };
      const lookup = await fetchLastCompletedMainGuardSha({ env: ciEnv, fetchImpl, headSha });
      expect(lookup).toEqual({ status: 'error', reason: expectedReason });

      const result = await resolvePushSelection({
        before: commitA,
        env: ciEnv,
        read: fixtureGit,
        existingFiles: fixtureFiles,
        fetchImpl,
      });
      expect(result).toMatchObject({
        run: true,
        reason: 'actions-lookup-failed',
        baseSha: null,
        headSha,
        baseSource: 'fallback',
      });
      expect(result.files).toEqual([...GLOBAL_INVARIANT_FILES].sort());
    });

    test('malformed JSON and non-array workflow_runs fail closed to global invariants', async () => {
      const badJsonFetch = async () => ({
        ok: true,
        status: 200,
        json: async () => { throw new SyntaxError('Unexpected token <'); },
      });
      expect(await fetchLastCompletedMainGuardSha({ env: ciEnv, fetchImpl: badJsonFetch, headSha }))
        .toEqual({ status: 'error', reason: 'invalid-json' });

      const badJsonResult = await resolvePushSelection({
        before: commitA,
        env: ciEnv,
        read: fixtureGit,
        existingFiles: fixtureFiles,
        fetchImpl: badJsonFetch,
      });
      expect(badJsonResult).toMatchObject({
        run: true,
        reason: 'actions-lookup-failed',
        baseSha: null,
        headSha,
        baseSource: 'fallback',
      });
      expect(badJsonResult.files).toEqual([...GLOBAL_INVARIANT_FILES].sort());

      for (const badPayload of [null, {}, { workflow_runs: 'not-an-array' }]) {
        const badPayloadFetch = async () => jsonResponse(badPayload, 200);
        expect(await fetchLastCompletedMainGuardSha({ env: ciEnv, fetchImpl: badPayloadFetch, headSha }))
          .toEqual({ status: 'error', reason: 'invalid-payload' });

        const result = await resolvePushSelection({
          before: commitA,
          env: ciEnv,
          read: fixtureGit,
          existingFiles: fixtureFiles,
          fetchImpl: badPayloadFetch,
        });
        expect(result).toMatchObject({
          run: true,
          reason: 'actions-lookup-failed',
          baseSha: null,
          headSha,
          baseSource: 'fallback',
        });
        expect(result.files).toEqual([...GLOBAL_INVARIANT_FILES].sort());
      }
    });

    test('10 cancelled runs (burst exhaustion) fail closed even when before..HEAD only edits README.md', async () => {
      const workflow_runs = Array.from({ length: 10 }, (_, idx) => ({
        id: 5000 - idx,
        conclusion: 'cancelled',
        head_sha: commitA,
      }));
      const fetchImpl = async () => jsonResponse({ workflow_runs }, 200);

      expect(await fetchLastCompletedMainGuardSha({ env: ciEnv, fetchImpl, headSha }))
        .toEqual({ status: 'exhausted' });

      const result = await resolvePushSelection({
        before: commitA,
        env: ciEnv,
        read: fixtureGit,
        existingFiles: fixtureFiles,
        fetchImpl,
      });
      expect(result).toMatchObject({
        run: true,
        reason: 'cancelled-run-burst-exhausted',
        baseSha: null,
        headSha,
        baseSource: 'fallback',
      });
      expect(result.files).toEqual([...GLOBAL_INVARIANT_FILES].sort());
    });

    test.each([
      'startup_failure',
      'stale',
      'action_required',
      'skipped',
      'neutral',
      null,
    ])('skips non-executed %s conclusion and widens to earlier qualifying run, or fails closed if none exists', async nonExecuted => {
      expect(QUALIFYING_RUN_CONCLUSIONS.has(nonExecuted)).toBe(false);

      // Case 1: earlier qualifying run exists -> widens past commitA to catch the migration.
      const withEarlierQualifying = async () => jsonResponse({
        workflow_runs: [
          { id: 4002, conclusion: nonExecuted, head_sha: commitA },
          { id: 4001, conclusion: 'success', head_sha: lastCompleted },
        ],
      }, 200);

      expect(await fetchLastCompletedMainGuardSha({ env: ciEnv, fetchImpl: withEarlierQualifying, headSha }))
        .toEqual({ status: 'found', sha: lastCompleted });

      const widened = await resolvePushSelection({
        before: commitA,
        env: ciEnv,
        read: fixtureGit,
        existingFiles: fixtureFiles,
        fetchImpl: withEarlierQualifying,
      });
      expect(widened).toMatchObject({
        run: true,
        baseSha: lastCompleted,
        headSha,
        baseSource: 'last-completed-run',
        migrationChanged: true,
      });
      expect(widened.files).toEqual([...GLOBAL_INVARIANT_FILES].sort());

      // Case 2: no earlier qualifying run exists -> fails closed to global invariants.
      const withoutEarlierQualifying = async () => jsonResponse({
        workflow_runs: [
          { id: 4002, conclusion: nonExecuted, head_sha: commitA },
        ],
      }, 200);

      expect(await fetchLastCompletedMainGuardSha({ env: ciEnv, fetchImpl: withoutEarlierQualifying, headSha }))
        .toEqual({ status: 'exhausted' });

      const failedClosed = await resolvePushSelection({
        before: commitA,
        env: ciEnv,
        read: fixtureGit,
        existingFiles: fixtureFiles,
        fetchImpl: withoutEarlierQualifying,
      });
      expect(failedClosed).toMatchObject({
        run: true,
        reason: 'cancelled-run-burst-exhausted',
        baseSha: null,
        headSha,
        baseSource: 'fallback',
      });
      expect(failedClosed.files).toEqual([...GLOBAL_INVARIANT_FILES].sort());
    });

    test.each(['success', 'failure', 'timed_out'])('widens cleanly across cancelled runs to qualifying %s run', async conclusion => {
      expect(QUALIFYING_RUN_CONCLUSIONS.has(conclusion)).toBe(true);
      const fetchImpl = async () => jsonResponse({
        workflow_runs: [
          { id: 999999, conclusion: 'success', head_sha: headSha },
          { id: 6002, conclusion: 'cancelled', head_sha: commitA },
          { id: 6001, conclusion, head_sha: lastCompleted },
        ],
      }, 200);

      expect(await fetchLastCompletedMainGuardSha({ env: ciEnv, fetchImpl, headSha }))
        .toEqual({ status: 'found', sha: lastCompleted });

      const result = await resolvePushSelection({
        before: commitA,
        env: ciEnv,
        read: fixtureGit,
        existingFiles: fixtureFiles,
        fetchImpl,
      });
      expect(result).toMatchObject({
        run: true,
        baseSha: lastCompleted,
        headSha,
        baseSource: 'last-completed-run',
        migrationChanged: true,
      });
      expect(result.files).toEqual([...GLOBAL_INVARIANT_FILES].sort());
    });

    test('genuine empty history falls back to before..HEAD normally', async () => {
      const emptyFetch = async () => jsonResponse({ workflow_runs: [] }, 200);
      expect(await fetchLastCompletedMainGuardSha({ env: ciEnv, fetchImpl: emptyFetch, headSha }))
        .toEqual({ status: 'empty' });

      const result = await resolvePushSelection({
        before: commitA,
        env: ciEnv,
        read: fixtureGit,
        existingFiles: fixtureFiles,
        fetchImpl: emptyFetch,
      });
      expect(result).toMatchObject({
        run: false,
        files: [],
        reason: 'no-db-changes',
        baseSha: commitA,
        headSha,
        baseSource: 'before',
      });

      // Only currentRunId / headSha present in a short page is also empty prior history.
      const onlySelfFetch = async () => jsonResponse({
        workflow_runs: [{ id: 999999, conclusion: 'success', head_sha: headSha }],
      }, 200);
      expect(await fetchLastCompletedMainGuardSha({ env: ciEnv, fetchImpl: onlySelfFetch, headSha }))
        .toEqual({ status: 'empty' });
    });

    test('GITHUB_ACTIONS=true with missing GITHUB_TOKEN or GITHUB_REPOSITORY fails closed; outside CI skips cleanly', async () => {
      for (const brokenEnv of [
        { GITHUB_ACTIONS: 'true', GITHUB_TOKEN: '', GITHUB_REPOSITORY: 'MasarX/masarx-platform' },
        { GITHUB_ACTIONS: 'true', GITHUB_TOKEN: 'synthetic-token', GITHUB_REPOSITORY: '' },
      ]) {
        expect(await fetchLastCompletedMainGuardSha({ env: brokenEnv, fetchImpl: async () => jsonResponse({ workflow_runs: [] }), headSha }))
          .toEqual({ status: 'error', reason: 'missing-github-context' });

        const result = await resolvePushSelection({
          before: commitA,
          env: brokenEnv,
          read: fixtureGit,
          existingFiles: fixtureFiles,
        });
        expect(result).toMatchObject({
          run: true,
          reason: 'actions-lookup-failed',
          baseSha: null,
          headSha,
          baseSource: 'fallback',
        });
        expect(result.files).toEqual([...GLOBAL_INVARIANT_FILES].sort());
      }

      const localEnv = { GITHUB_ACTIONS: '', GITHUB_TOKEN: '', GITHUB_REPOSITORY: '' };
      expect(await fetchLastCompletedMainGuardSha({ env: localEnv, headSha }))
        .toEqual({ status: 'skipped' });

      const localResult = await resolvePushSelection({
        before: commitA,
        env: localEnv,
        read: fixtureGit,
        existingFiles: fixtureFiles,
      });
      expect(localResult).toMatchObject({
        run: false,
        files: [],
        reason: 'no-db-changes',
        baseSha: commitA,
        headSha,
        baseSource: 'before',
      });
    });
  });
});
