#!/usr/bin/env node

/**
 * Repository structure guard.
 * Ensures we keep the Supabase-first layout without stray artefacts or
 * accidentally untracked configuration changes.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { parse: parseToml } = require('smol-toml');

const rulesPath = 'config/lint/structure-rules.json';
const supabaseConfigPath = 'supabase/config.toml';

function readText(repoRoot, relativePath, { optional = false } = {}) {
  try {
    return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
  } catch (error) {
    if (optional && error.code === 'ENOENT') return undefined;
    throw new Error(`Unable to read ${relativePath} (${error.code || error.name}).`);
  }
}

function gitPaths(repoRoot, command, args = []) {
  const gitArgs = [command, '-z', ...args];
  const result = spawnSync('git', gitArgs, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error || result.status !== 0) {
    const reason = result.error?.message || result.stderr?.trim() || result.signal || `exit ${result.status}`;
    throw new Error(`git ${gitArgs.join(' ')} failed: ${reason}`);
  }
  return result.stdout.split('\0').filter(Boolean);
}

function ruleEntries(rules, key, parseEntry) {
  const entries = rules[key];
  if (!Array.isArray(entries)) {
    throw new Error(`${rulesPath}: ${key} must be an array.`);
  }
  return entries.map((entry, index) => parseEntry(entry, `${rulesPath}: ${key}[${index}]`));
}

function ruleObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
}

function ruleText(value, label, { optional = false } = {}) {
  if (optional && value === undefined) return '';
  if (typeof value !== 'string' || (!optional && !value.trim())) {
    throw new Error(`${label} must be ${optional ? 'a string' : 'a non-empty string'}.`);
  }
  return value.trim();
}

function loadStructureRules(repoRoot) {
  const raw = readText(repoRoot, rulesPath);
  let rules;
  try {
    rules = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error(`Invalid JSON in ${rulesPath}.`);
  }
  ruleObject(rules, rulesPath);

  const forbiddenPaths = ruleEntries(rules, 'forbidden_paths', (entry, label) => {
    if (typeof entry === 'string') return { path: ruleText(entry, label), message: '' };
    ruleObject(entry, label);
    return {
      path: ruleText(entry.path, `${label}.path`),
      message: ruleText(entry.message, `${label}.message`, { optional: true }),
    };
  });

  const forbiddenTrackedPaths = ruleEntries(rules, 'forbidden_tracked_path_regexes', (entry, label) => {
    ruleObject(entry, label);
    const id = ruleText(entry.id, `${label}.id`, { optional: true }) || 'rule';
    const pattern = ruleText(entry.regex, `${label}.regex`);
    let regex;
    try {
      regex = new RegExp(pattern, 'i');
    } catch {
      throw new Error(`${label}: invalid regex (${id}).`);
    }
    const message = ruleText(entry.message, `${label}.message`, { optional: true });
    return { regex, message: message || `Tracked files match forbidden pattern (${id}).` };
  });

  const allowedScripts = ruleEntries(rules, 'scripts_root_allowed_files', ruleText);
  const scriptsRootMessage = ruleText(rules.scripts_root_message, `${rulesPath}: scripts_root_message`, { optional: true });
  return { forbiddenPaths, forbiddenTrackedPaths, allowedScripts, scriptsRootMessage };
}

function formatMatches(files, limit) {
  const shown = files.slice(0, limit).join(', ');
  return files.length > limit ? `${shown} (+${files.length - limit} more)` : shown;
}

function checkRepositoryLayout(repoRoot) {
  const { forbiddenPaths, forbiddenTrackedPaths, allowedScripts, scriptsRootMessage } = loadStructureRules(repoRoot);
  const errors = [];

  for (const rule of forbiddenPaths) {
    // Absence is expected for a forbidden path. Any other stat error prevents checking it.
    if (fs.lstatSync(path.join(repoRoot, rule.path), { throwIfNoEntry: false })) {
      errors.push(rule.message || `Remove ${rule.path}. Use the canonical directories instead.`);
    }
  }

  const allowed = new Set(allowedScripts);
  const extras = fs.readdirSync(path.join(repoRoot, 'scripts'), { withFileTypes: true })
    .filter((entry) => entry.isFile() && !allowed.has(entry.name))
    .map((entry) => entry.name);
  if (extras.length > 0) {
    const message = scriptsRootMessage || 'Move unexpected scripts/ root files into a subdirectory.';
    errors.push(`${message} Found: ${formatMatches(extras, 10)}`);
  }

  const tracked = gitPaths(repoRoot, 'ls-files');
  for (const rule of forbiddenTrackedPaths) {
    const matches = tracked.filter((file) => rule.regex.test(file));
    if (matches.length > 0) {
      errors.push(`${rule.message} Files: ${formatMatches(matches, 20)}`);
    }
  }

  const trackedLogs = gitPaths(repoRoot, 'ls-files', ['--', 'logs', 'logs/**']);
  if (trackedLogs.length > 0) {
    errors.push(`Logs directory must stay untracked. Files: ${trackedLogs.join(', ')}`);
  }

  const trackedTemp = gitPaths(repoRoot, 'ls-files', ['--', 'temp', 'temp/**', 'tmp', 'tmp/**', 'temp.txt']);
  if (trackedTemp.length > 0) {
    errors.push(`Temporary artefacts detected: ${trackedTemp.join(', ')}`);
  }

  const trackedRootArtifacts = gitPaths(repoRoot, 'ls-files', ['--', ':(top)tmp-*', ':(top)temp-*', ':(top)-']);
  if (trackedRootArtifacts.length > 0) {
    errors.push(
      `Root-level debug artefacts must not be tracked (use tmp/ or docs/ops/evidence instead). Files: ${trackedRootArtifacts.join(', ')}`
    );
  }

  const lockfile = fs.statSync(path.join(repoRoot, 'package-lock.json'), { throwIfNoEntry: false });
  if (!tracked.includes('package-lock.json') || !lockfile?.isFile()) {
    errors.push('package-lock.json must exist and be tracked to guarantee deterministic installs.');
  }

  return errors;
}

// Non-blocking for historical files. Fail on time-bound RANGE partitions in new or modified migrations.
const hardDatePartitionName = /CREATE\s+TABLE\s+\w+_20\d{2}_(?:\d{2}|w\d{2})\s+PARTITION\s+OF/i;
const hardDateBounds = /FOR\s+VALUES\s+FROM\s*\('\d{4}-\d{2}-\d{2}'\)\s+TO\s*\('\d{4}-\d{2}-\d{2}'\)/i;

function checkMigrationDdl(repoRoot) {
  const migrationScope = ['--', 'supabase/migrations/'];
  const diffArgs = ['--name-only', '--no-renames', '--diff-filter=d'];
  const changed = new Set([
    ...gitPaths(repoRoot, 'diff', [...diffArgs, ...migrationScope]),
    ...gitPaths(repoRoot, 'diff', [...diffArgs, '--cached', ...migrationScope]),
    ...gitPaths(repoRoot, 'ls-files', ['--others', '--exclude-standard', ...migrationScope]),
  ].filter((file) => file.endsWith('.sql')));

  const historical = gitPaths(repoRoot, 'ls-files', ['--', 'supabase/migrations/**/*.sql']);
  const deleted = new Set(gitPaths(repoRoot, 'ls-files', ['--deleted', ...migrationScope]));
  const errors = [];
  const warnings = [];
  for (const relativePath of new Set([...changed, ...historical])) {
    // An unstaged deletion can still appear in the index or staged diff.
    const sql = readText(repoRoot, relativePath, { optional: deleted.has(relativePath) });
    if (sql === undefined || (!hardDatePartitionName.test(sql) && !hardDateBounds.test(sql))) continue;

    const message = `${relativePath} contains time-bound RANGE partition DDL. Use create_next_partitions() + helpers instead.`;
    const findings = changed.has(relativePath) ? errors : warnings;
    findings.push(message);
  }
  return { errors, warnings };
}

function checkSupabaseConfig(repoRoot) {
  const config = readText(repoRoot, supabaseConfigPath);
  if (/AUTO-OVERLAY-BEGIN/.test(config)) {
    throw new Error(`Local overlay detected in ${supabaseConfigPath}. Run \`npm run local:stop\` before committing.`);
  }
  try {
    parseToml(config);
  } catch {
    throw new Error(`Invalid TOML in ${supabaseConfigPath}.`);
  }
}

function reportFindings(write, heading, findings) {
  write(`[lint:structure] ${heading}`);
  for (const finding of findings) write(`  - ${finding}`);
}

function main(repoRoot) {
  try {
    const layoutErrors = checkRepositoryLayout(repoRoot);
    if (layoutErrors.length > 0) {
      reportFindings(console.error, 'Repository layout issues detected:', layoutErrors);
      return 1;
    }

    const { errors, warnings } = checkMigrationDdl(repoRoot);
    if (warnings.length > 0) reportFindings(console.warn, 'Warnings (non-blocking):', warnings);
    if (errors.length > 0) {
      reportFindings(console.error, 'Errors:', errors);
      return 1;
    }

    checkSupabaseConfig(repoRoot);
    console.log('[lint:structure] Repository layout is clean.');
    console.log('[lint:structure] No time-bound partition DDL in new migrations.');
    return 0;
  } catch (error) {
    console.error(`[lint:structure] ${error.message}`);
    return 1;
  }
}

if (require.main === module) {
  process.exitCode = main(path.resolve(__dirname, '..', '..'));
}

module.exports = { main };
