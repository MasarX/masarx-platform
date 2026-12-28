'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const FAIL_CLOSED_OUTPUTS = Object.freeze({
  unit: 'true',
  ui: 'true',
  typecheck: 'true',
  console_v2_vitest: 'true',
  tia_mode: 'full',
  affected_unit_tests: '',
  affected_ui_tests: '',
  affected_console_v2_tests: '',
});

// Main pushes use the current trusted selector with the immediately preceding commit as their base.
// Keep CI-only changes out of the pure unit lane. Their workflow and selector contracts still run in
// the append-only checks, while a selector failure or any source change remains fail-closed.
const CI_ONLY_PATHS = Object.freeze([
  /^\.github\//,
  /^config\/(?:ci|docs|qa)\//,
  /^docs\/.+\.md$/,
  /^[^/]+\.md$/,
  /^(?:CODEOWNERS|LICENSE)$/,
  /^scripts\/(?:ci-hosted|ops\/ci)\//,
]);

function isCiOnlyChange(files) {
  return Array.isArray(files) && files.length > 0 && files.every(file =>
    CI_ONLY_PATHS.some(pattern => pattern.test(file)));
}

function gitOutput(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    timeout: 15000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function extractBaseFile(base, repoPath, destPath, cwd) {
  const treeLine = gitOutput(['ls-tree', base, '--', repoPath], cwd).trim();
  if (!treeLine.startsWith('100644 blob ')) return false;
  const content = execFileSync('git', ['show', `${base}:${repoPath}`], {
    cwd,
    maxBuffer: 4 * 1024 * 1024,
    timeout: 15000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  fs.writeFileSync(destPath, content);
  return true;
}

function parseKeyValues(stdout) {
  const result = {};
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    result[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return result;
}

function evaluateSelfGate({
  cwd = process.cwd(),
  event = process.env.GITHUB_EVENT_NAME || 'pull_request',
  runnerTemp = process.env.RUNNER_TEMP || os.tmpdir(),
  alwaysOnTypecheck = true,
  withTia = false,
} = {}) {
  const selectivePush = event === 'push';
  if (event !== 'pull_request' && !selectivePush) {
    return {
      base: '',
      ...FAIL_CLOSED_OUTPUTS,
      source: `full_event:${event}`,
    };
  }

  let base = '';
  let tempDir = '';
  try {
    base = gitOutput(['rev-parse', '--verify', 'HEAD^1^{commit}'], cwd).trim();
    if (!/^[a-f0-9]{40}$/.test(base)) throw new Error('Invalid HEAD^1 commit SHA');

    tempDir = fs.mkdtempSync(path.join(runnerTemp, 'self-gate-'));
    const changesPath = path.join(tempDir, 'changes.cjs');
    const tiaPath = path.join(tempDir, 'workspace-tia.cjs');
    if (selectivePush) {
      for (const file of ['changes.cjs', 'workspace-tia.cjs']) {
        const sourcePath = path.join(cwd, 'scripts/ci-hosted', file);
        if (!fs.existsSync(sourcePath)) return { base, ...FAIL_CLOSED_OUTPUTS, source: `missing_current_${file}` };
        fs.copyFileSync(sourcePath, path.join(tempDir, file));
      }
    } else {
      if (!extractBaseFile(base, 'scripts/ci-hosted/changes.cjs', changesPath, cwd)) {
        return { base, ...FAIL_CLOSED_OUTPUTS, source: 'missing_base_changes' };
      }
      extractBaseFile(base, 'scripts/ci-hosted/workspace-tia.cjs', tiaPath, cwd);
    }

    const selectorArgs = [changesPath, base, ...(withTia ? ['--with-tia'] : [])];
    const run = spawnSync(process.execPath, selectorArgs, {
      cwd,
      env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', ...(withTia ? { CI_COMPUTE_TIA: '1' } : {}) },
      encoding: 'utf8',
      timeout: 30000,
    });
    if (run.error || run.status !== 0) {
      return {
        base,
        ...FAIL_CLOSED_OUTPUTS,
        source: `selector_failed:${run.status ?? 'error'}`,
      };
    }

    const parsed = parseKeyValues(run.stdout);
    if (!['true', 'false'].includes(parsed.unit) || !['true', 'false'].includes(parsed.ui)) {
      return { base, ...FAIL_CLOSED_OUTPUTS, source: 'invalid_selector_output' };
    }

    const selected = {
      base,
      unit: parsed.unit,
      ui: parsed.ui,
      // Whole-workspace typecheck is always-on at t=0 on PRs.
      typecheck: alwaysOnTypecheck ? 'true' : (parsed.typecheck === 'false' ? 'false' : 'true'),
      console_v2_vitest: parsed.console_v2_vitest === 'false' ? 'false' : 'true',
      tia_mode: parsed.tia_mode || 'full',
      affected_unit_tests: parsed.affected_unit_tests || '',
      affected_ui_tests: parsed.affected_ui_tests || '',
      affected_console_v2_tests: parsed.affected_console_v2_tests || '',
      source: 'trusted_base_selector',
    };
    if (selectivePush) {
      const pushSelected = {
        ...selected,
        // The non-PR main train requires UI inventories and Console V2 coverage even when the
        // unit selector narrows the Jest lane. Keep those lanes fail-closed and always present.
        ui: 'true',
        console_v2_vitest: 'true',
      };
      const selector = require(changesPath);
      const files = selector.changedPaths(base, (command, args, options) =>
        execFileSync(command, args, { ...options, cwd }));
      if (isCiOnlyChange(files)) {
        return {
          ...pushSelected,
          unit: 'false',
          ui: 'true',
          console_v2_vitest: 'true',
          tia_mode: 'full',
          affected_unit_tests: '',
          source: 'trusted_current_selector_ci_only',
        };
      }
      return { ...pushSelected, source: 'trusted_current_selector' };
    }
    return selected;
  } catch (err) {
    return {
      base,
      ...FAIL_CLOSED_OUTPUTS,
      source: `fail_closed:${err.message}`,
    };
  } finally {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function writeOutputs(values, outputFile = process.env.GITHUB_OUTPUT) {
  const lines = Object.entries(values).map(([k, v]) => `${k}=${v}`);
  for (const line of lines) console.log(line);
  if (outputFile) {
    fs.appendFileSync(outputFile, `${lines.join('\n')}\n`);
  }
}

if (require.main === module) {
  const withTia = process.argv.slice(2).includes('--with-tia') || process.env.CI_COMPUTE_TIA === '1';
  const result = evaluateSelfGate({ withTia });
  if (process.argv.includes('--partition-plan')) {
    const { selectTiaFiles, partitionTiaFiles } = require('./jest.cjs');
    const { prLayout, evidence, verifyShardPartition } = require('./shard-completeness.cjs');
    const provenance = JSON.parse(process.env.GATE_PROVENANCE);
    if (result.base !== provenance.base_sha) throw new Error('Unexpected partition selector base');
    const files = selectTiaFiles('unit', { TIA_MODE: result.tia_mode, TIA_TEST_FILES: result.affected_unit_tests });
    let unitFiles = null;
    if (files) {
      const { legs } = prLayout.unit;
      const assignments = legs.map((_, i) => partitionTiaFiles(files, (i + 1) + '/' + legs.length, 'unit', result.base));
      verifyShardPartition(files, assignments.filter(part => part.length), { label: 'Unit TIA' });
      unitFiles = assignments.map(evidence);
    }
    const selection = { provenance, unitFiles, vitest: result.console_v2_vitest !== 'false' };
    writeOutputs({ partition_selection: JSON.stringify(selection) });
  } else {
    writeOutputs(result);
  }
}

module.exports = { evaluateSelfGate, parseKeyValues, FAIL_CLOSED_OUTPUTS };
