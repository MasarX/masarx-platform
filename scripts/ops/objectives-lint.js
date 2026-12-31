#!/usr/bin/env node
/**
 * Objectives Lint
 * Verifies code changes comply with project objectives:
 * - Zero hardcoding (no hard-coded DSNs/URLs in source or migrations)
 * - SIMPLE / best practice / SCALABLE / DYNAMIC (heuristic hints only)
 *
 * This is a heuristic scanner intended to catch obvious violations early.
 * It scans source (scripts/, supabase/functions/) and SQL migrations (supabase/migrations),
 * and ignores tests, docs, and environment templates.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = process.cwd();

function parseIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value ? null : parsed;
}

function lintNowDate() {
  const raw = String(process.env.OBJECTIVES_LINT_NOW || new Date().toISOString());
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) throw new Error(`Invalid OBJECTIVES_LINT_NOW: ${raw}`);
  return parsed.toISOString().slice(0, 10);
}

function shouldSkipDir(relPosix) {
  const parts = relPosix.split('/').filter(Boolean);
  const last = parts[parts.length - 1] || '';
  if (parts.includes('node_modules') || parts.includes('.git')) return true;
  // Skip Vercel build output + local linkage artifacts (.vercel/output). These are not source-of-truth
  // and commonly embed localhost/Supabase URL literals.
  if (parts.includes('.vercel')) return true;
  // Skip generated build artifacts (e.g., Vite build/, dist/) which can include
  // inlined localhost/Supabase URL literals and are not source-of-truth.
  if (last === 'build' || last === 'dist' || last === '.next') return true;
  if (last === '.turbo' || last === 'coverage' || last === 'storybook-static') return true;
  if (last === 'test-results' || last === 'playwright-report') return true;
  if (relPosix === 'docs' || relPosix.startsWith('docs/')) return true;
  if (relPosix === 'tests' || relPosix.startsWith('tests/')) return true;
  if (relPosix === 'supabase/tests' || relPosix.startsWith('supabase/tests/')) return true;
  if (relPosix === 'config/env' || relPosix.startsWith('config/env/')) return true;
  // Preserve prior behavior: ignore only root-level temp dirs, not nested scripts/tmp used by unit tests.
  if (relPosix === 'tmp' || relPosix === 'temp' || relPosix === '.tmp') return true;
  return false;
}

function walk(dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    const rel = path.relative(root, p).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      if (shouldSkipDir(rel)) continue;
      acc = walk(p, acc);
    } else {
      acc.push(rel);
    }
  }
  return acc;
}

function readSafe(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function readBaselineFile(filePath, nowDate = lintNowDate()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const errors = [];
    const entries = { rls_missing: [], policy_missing: [] };
    const seen = new Set();
    const maxExpiry = new Date(`${nowDate}T00:00:00.000Z`);
    maxExpiry.setUTCDate(maxExpiry.getUTCDate() + 90);
    for (const category of Object.keys(entries)) {
      if (!Array.isArray(parsed[category])) {
        errors.push(`${category} must be an array`);
        continue;
      }
      for (const [index, entry] of parsed[category].entries()) {
        const key = typeof entry === 'string' ? entry.trim() : String(entry?.key || '').trim();
        const expiresAt = typeof entry === 'object' && entry ? entry.expires_at : undefined;
        const reason = typeof entry === 'object' && entry ? String(entry.reason || '').trim() : '';
        if (!key) errors.push(`${category}[${index}] is missing key`);
        if (typeof entry !== 'object' || !entry || !Object.prototype.hasOwnProperty.call(entry, 'expires_at')) {
          errors.push(`${category}[${index}] (${key || '<unknown>'}) is missing expires_at`);
        } else if (!parseIsoDate(expiresAt)) {
          errors.push(`${category}[${index}] (${key}) has invalid expires_at`);
        } else {
          if (expiresAt < nowDate) errors.push(`${category}[${index}] (${key}) is expired (${expiresAt})`);
          if (parseIsoDate(expiresAt) > maxExpiry) {
            errors.push(`${category}[${index}] (${key}) expires more than 90 days after now`);
          }
        }
        if (!reason || reason.length > 90) {
          errors.push(`${category}[${index}] (${key || '<unknown>'}) requires a short reason`);
        }
        if (key && seen.has(`${category}|${key}`)) errors.push(`${category}[${index}] duplicates ${key}`);
        if (key) seen.add(`${category}|${key}`);
        entries[category].push({ key, expires_at: expiresAt, reason });
      }
    }
    return {
      exists: true,
      errors,
      rls: new Set(entries.rls_missing.map((entry) => entry.key).filter(Boolean)),
      policy: new Set(entries.policy_missing.map((entry) => entry.key).filter(Boolean)),
      entries,
    };
  } catch (error) {
    const exists = error.code !== 'ENOENT';
    return {
      exists,
      errors: exists ? [error.message] : [],
      rls: new Set(),
      policy: new Set(),
      entries: { rls_missing: [], policy_missing: [] },
    };
  }
}

function stripSqlComments(content) {
  return content
    .replace(/--[^\r\n]*/g, (comment) => comment.replace(/[^\r\n]/g, ' '))
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\r\n]/g, ' '));
}

function normalizeSqlIdentifier(identifier) {
  const value = String(identifier || '').trim();
  if (!value) return '';
  if (value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1).replace(/""/g, '"').toLowerCase();
  return value.toLowerCase();
}

const sqlIdentifier = '(?:"(?:""|[^"])+"|[A-Za-z_][A-Za-z0-9_$]*)';
const qualifiedSqlIdentifierSource = `(?:${sqlIdentifier}\\s*\\.\\s*)?${sqlIdentifier}`;

function qualifiedTableName(match) {
  const value = typeof match === 'string' ? match : match?.[0];
  if (!value) return '';
  const parts = value.trim().match(new RegExp(
    `^(?:(${sqlIdentifier})\\s*\\.\\s*)?(${sqlIdentifier})$`, 'i'
  ));
  if (!parts) return '';
  const schema = normalizeSqlIdentifier(parts[1]);
  const table = normalizeSqlIdentifier(parts[2]);
  return schema ? `${schema}.${table}` : table;
}

function indexTableName(value) {
  return String(value || '').replace(/^public\./i, '').toLowerCase();
}

function buildMigrationSecurityIndex(migrationFiles) {
  const activeRls = new Map();
  const activePolicy = new Map();
  const retired = new Map();
  const parents = new Map();
  const renames = new Map();
  const setPolicy = (table, name, file) => {
    if (!table || !name) return;
    if (!activePolicy.has(table)) activePolicy.set(table, new Map());
    activePolicy.get(table).set(name, file);
  };
  const dropPolicy = (table, name) => {
    activePolicy.get(table)?.delete(name);
    if (activePolicy.get(table)?.size === 0) activePolicy.delete(table);
  };
  for (const file of migrationFiles) {
    const content = stripSqlComments(readSafe(path.join(root, file)));
    for (const statement of content.split(';')) {
      const createPartition = statement.match(new RegExp(
        `\\bCREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${qualifiedSqlIdentifierSource})\\s+PARTITION\\s+OF\\s+(${qualifiedSqlIdentifierSource})`, 'i'
      ));
      if (createPartition) {
        const child = indexTableName(qualifiedTableName(createPartition[1]));
        const parent = indexTableName(qualifiedTableName(createPartition[2]));
        if (child && parent) parents.set(child, parent);
      }
      const tableAfter = (keyword) => {
        const match = statement.match(new RegExp(
          `\\b${keyword}\\s+(?:IF\\s+(?:NOT\\s+)?EXISTS\\s+)?(?:ONLY\\s+)?(${qualifiedSqlIdentifierSource})`, 'i'
        ));
        return match ? indexTableName(qualifiedTableName(match[1])) : '';
      };
      const rlsTable = statement.match(new RegExp(
        `\\bALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(${qualifiedSqlIdentifierSource})\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY\\b`, 'i'
      ));
      if (rlsTable) {
        const table = indexTableName(qualifiedTableName(rlsTable[1]));
        activeRls.set(table, file);
        retired.delete(table);
      }
      const disableTable = statement.match(new RegExp(
        `\\bALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(${qualifiedSqlIdentifierSource})\\s+DISABLE\\s+ROW\\s+LEVEL\\s+SECURITY\\b`, 'i'
      ));
      if (disableTable) activeRls.delete(indexTableName(qualifiedTableName(disableTable[1])));
      const policy = statement.match(new RegExp(
        `\\bCREATE\\s+POLICY\\s+(${sqlIdentifier})\\s+ON\\s+(?:ONLY\\s+)?(${qualifiedSqlIdentifierSource})`, 'i'
      ));
      if (policy) {
        const table = indexTableName(qualifiedTableName(policy[2]));
        setPolicy(table, normalizeSqlIdentifier(policy[1]), file);
        retired.delete(table);
      }
      const droppedPolicy = statement.match(new RegExp(
        `\\bDROP\\s+POLICY\\s+(?:IF\\s+EXISTS\\s+)?(${sqlIdentifier})\\s+ON\\s+(?:ONLY\\s+)?(${qualifiedSqlIdentifierSource})`, 'i'
      ));
      if (droppedPolicy) dropPolicy(indexTableName(qualifiedTableName(droppedPolicy[2])), normalizeSqlIdentifier(droppedPolicy[1]));
      const dropTable = tableAfter('DROP\\s+TABLE');
      if (dropTable) {
        activeRls.delete(dropTable);
        activePolicy.delete(dropTable);
        parents.delete(dropTable);
        renames.delete(dropTable);
        retired.set(dropTable, file);
      }
      const renameTable = statement.match(new RegExp(
        `\\bALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(${qualifiedSqlIdentifierSource})\\s+RENAME\\s+TO\\s+(${sqlIdentifier})`, 'i'
      ));
      if (renameTable) {
        const qualifiedOld = qualifiedTableName(renameTable[1]);
        const oldTable = indexTableName(qualifiedOld);
        const oldParts = qualifiedOld.split('.');
        const oldSchema = oldParts.length === 2 ? oldParts[0] : '';
        const newShort = normalizeSqlIdentifier(renameTable[2]);
        const newTable = indexTableName(oldSchema ? `${oldSchema}.${newShort}` : newShort);
        if (parents.has(oldTable) && newTable) parents.set(newTable, parents.get(oldTable));
        activeRls.delete(oldTable);
        activePolicy.delete(oldTable);
        parents.delete(oldTable);
        retired.set(oldTable, file);
        if (newTable && newTable !== oldTable) renames.set(oldTable, { target: newTable, file });
      }
      const createTable = statement.match(new RegExp(
        `\\bCREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${qualifiedSqlIdentifierSource})`, 'i'
      ));
      if (createTable) {
        const created = indexTableName(qualifiedTableName(createTable[1]));
        retired.delete(created);
        renames.delete(created);
      }
    }
  }
  return { rls: activeRls, policy: activePolicy, retired, parents, renames,
    partitionSecurityHardeningFile: 'supabase/migrations/202512271000_partition_security_hardening.sql' };
}

function hasHistoricalProtection(table, kind, securityIndex, findingFile) {
  const mayInheritParent = /^supabase\/migrations\/[^/]+\.sql$/i.test(findingFile)
    && findingFile.localeCompare(securityIndex.partitionSecurityHardeningFile) < 0;
  const queue = [indexTableName(table)];
  const seen = new Set();
  while (queue.length) {
    const candidate = queue.shift();
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    const protection = securityIndex[kind].get(candidate);
    const protectionFile = protection instanceof Map ? Array.from(protection.values()).sort().at(-1) : protection;
    const retiredFile = securityIndex.retired.get(candidate);
    if (protectionFile && protectionFile.localeCompare(findingFile) > 0) return true;
    if (retiredFile && retiredFile.localeCompare(findingFile) > 0) return true;
    const rename = securityIndex.renames.get(candidate);
    if (rename && rename.file.localeCompare(findingFile) >= 0) queue.push(rename.target);
    if (mayInheritParent && securityIndex.parents.has(candidate)) queue.push(securityIndex.parents.get(candidate));
  }
  return false;
}

function isGeneratedSharedMirror(rel) {
  const relPosix = rel.replace(/\\/g, '/');
  if (!/^supabase\/functions\/[^/]+\/_shared\/.+$/.test(relPosix)) return false;
  // Explicitly keep tracked nested sources, even if an ignore pattern also matches.
  if (spawnSync('git', ['ls-files', '--error-unmatch', '--', relPosix], {
    cwd: root, stdio: 'ignore',
  }).status !== 1) return false;
  return spawnSync('git', ['check-ignore', '-q', '--', relPosix], {
    cwd: root, stdio: 'ignore',
  }).status === 0;
}

let files = walk(root)
  .filter((f) => /\.(js|ts|mjs|cjs|sql)$/i.test(f))
  .filter((f) => !/^(docs|tests|supabase\/tests|config\/env|emdash)\//.test(f))
  .filter((f) => !/^supabase\/migrations\/archive\//.test(f.replace(/\\/g, '/')));
files = files.filter((f) => !isGeneratedSharedMirror(f));
const includeRe = process.env.OBJECTIVES_LINT_INCLUDE ? new RegExp(process.env.OBJECTIVES_LINT_INCLUDE) : null;
if (includeRe) files = files.filter((f) => includeRe.test(f.replace(/\\/g, '/')));
const hasIncludeFilter = Boolean(includeRe);

const expectedFilesRaw = String(process.env.OBJECTIVES_LINT_EXPECTED_FILES_JSON || '').trim();
if (expectedFilesRaw) {
  let expectedFiles;
  try {
    expectedFiles = JSON.parse(expectedFilesRaw);
  } catch {
    console.error('[objectives-lint] Invalid OBJECTIVES_LINT_EXPECTED_FILES_JSON.');
    process.exit(1);
  }
  if (!Array.isArray(expectedFiles) || expectedFiles.some((file) => typeof file !== 'string')) {
    console.error('[objectives-lint] Expected-file coverage must be a JSON string array.');
    process.exit(1);
  }
  const expected = uniqSorted(expectedFiles.map((file) => file.replace(/\\/g, '/')));
  const scanned = uniqSorted(files.map((file) => file.replace(/\\/g, '/')));
  if (expected.length !== expectedFiles.length || JSON.stringify(expected) !== JSON.stringify(scanned)) {
    console.error(
      `[objectives-lint] Coverage mismatch: selected=${expected.length} scanned=${scanned.length}.`
    );
    console.error(`[objectives-lint] Selected: ${expected.join(', ') || '<none>'}`);
    console.error(`[objectives-lint] Scanned: ${scanned.join(', ') || '<none>'}`);
    process.exit(1);
  }
  console.log(`[objectives-lint] Coverage verified: selected=${expected.length} scanned=${scanned.length}.`);
}

const enforceRlsMissingLegacy = String(process.env.OBJECTIVES_ENFORCE_RLS_MISSING || '0') === '1' && hasIncludeFilter;
const enforcePolicyMissingLegacy = String(process.env.OBJECTIVES_ENFORCE_POLICY_MISSING || '0') === '1' && hasIncludeFilter;
const netNewMode = String(process.env.OBJECTIVES_LINT_NET_NEW_MODE || 'error').trim().toLowerCase();
const baselineFile = path.resolve(
  root,
  process.env.OBJECTIVES_LINT_BASELINE_FILE || path.join('config', 'ci', 'objectives-lint-baseline.json')
);
const writeBaseline = String(process.env.OBJECTIVES_LINT_WRITE_BASELINE || '0') === '1';
const allowMissingBaseline = String(process.env.OBJECTIVES_LINT_ALLOW_MISSING_BASELINE || '0') === '1';
let nowDate;
let baseline;
try {
  nowDate = lintNowDate();
  baseline = readBaselineFile(baselineFile, nowDate);
  if (!baseline.exists && allowMissingBaseline) baseline.errors = [];
} catch (error) {
  console.error(`[objectives-lint] ${error.message}`);
  process.exit(1);
}

const migrationFiles = walk(root)
  .filter((file) => /^supabase\/migrations\/[^/]+\.sql$/i.test(file))
  .sort((a, b) => a.localeCompare(b));
const migrationSecurityIndex = buildMigrationSecurityIndex(migrationFiles);

function classifyFindings(findings, baselineSet) {
  const baseline = [];
  const netNew = [];
  for (const finding of findings) {
    const key = String(finding.key || '').trim();
    if (key && baselineSet.has(key)) baseline.push(finding);
    else netNew.push(finding);
  }
  return { baseline, netNew };
}

function uniqSorted(values) {
  return Array.from(new Set(values)).sort((a, b) => a.localeCompare(b));
}

const violations = [];
const rlsMissing = [];
const policyMissing = [];

const RULES = {
  DSN_URL: { msg: 'Hard-coded DSN (postgres://) detected' },
  SUPABASE_URL: { msg: 'Hard-coded Supabase URL detected' },
  LOCALHOST: { msg: 'Localhost literal detected in source' },
  TENANT_LITERAL: { msg: 'Hard-coded tenant/client/org/sender id literal detected' },
  RLS_OFF: { msg: 'RLS disabled or bypass detected (row_security off / DISABLE RLS)' },
  RLS_MISSING: { msg: 'CREATE TABLE without ENABLE ROW LEVEL SECURITY detected' },
  POLICY_MISSING: { msg: 'CREATE TABLE without CREATE POLICY detected' },
};

function isSuppressed(lines, idx, code) {
  // Look on this line or up to 3 lines above for a suppression with justification
  // JS/TS: // objectives:allow <CODE> Justification: ...
  // SQL   : -- objectives:allow <CODE> Justification: ...
  const re = new RegExp(`objectives:allow\\s+${code}\\b.*Justification:`, 'i');
  for (let i = Math.max(0, idx - 3); i <= idx; i++) {
    const raw = lines[i] || '';
    const l = raw.trim();
    // Accept both line comments and inline markers after code
    if (re.test(l)) return true;
    const commentIdx = raw.indexOf('--');
    if (commentIdx >= 0) {
      const comment = raw.slice(commentIdx).trim();
      if (re.test(comment)) return true;
    }
    const jsCommentIdx = raw.indexOf('//');
    if (jsCommentIdx >= 0) {
      const comment = raw.slice(jsCommentIdx).trim();
      if (re.test(comment)) return true;
    }
  }
  return false;
}

for (const rel of files) {
  const relPosix = rel.replace(/\\/g, '/');
  if (relPosix === 'scripts/ops/objectives-lint.js') continue;
  const full = path.join(root, rel);
  const content = readSafe(full);
  const isSql = /\.(sql)$/i.test(rel);
  const sourceLines = content.split(/\r?\n/);
  const lines = (isSql ? stripSqlComments(content) : content).split(/\r?\n/);
  const createdTables = [];
  const rlsEnabledTables = new Set();
  const policyTables = new Set();
  // The canonical helper enables RLS and creates its service_role policy together.
  const serviceOnlyTables = new Set([...stripSqlComments(content)
    .matchAll(/^\s*(?:SELECT|PERFORM)\s+public\.enforce_service_only_rls_v1\s*\(\s*'("?[A-Za-z0-9_]+"?\."?[A-Za-z0-9_]+"?)'\s*::\s*regclass\s*\)\s*;/gmi)]
    .map((match) => indexTableName(match[1].replace(/"/g, '').toLowerCase())));
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // DSN URL
    if (/postgres(ql)?:\/\/(?!\[redacted\](?=['"`]|$))/i.test(line) && !isSuppressed(sourceLines, i, 'DSN_URL')) {
      violations.push({ file: relPosix, line: i + 1, rule: 'DSN_URL', msg: RULES.DSN_URL.msg });
    }
    // Supabase URL
    if (/https?:\/\/[a-z0-9-]+\.supabase\.co\b/i.test(line) && !isSuppressed(sourceLines, i, 'SUPABASE_URL')) {
      violations.push({ file: relPosix, line: i + 1, rule: 'SUPABASE_URL', msg: RULES.SUPABASE_URL.msg });
    }
    // Localhost literals (tests excluded by path filter)
    if (/(127\.0\.0\.1|https?:\/\/localhost(?:\:\d{2,5})?|localhost:\d{2,5})/i.test(line) && !isSuppressed(sourceLines, i, 'LOCALHOST')) {
      violations.push({ file: relPosix, line: i + 1, rule: 'LOCALHOST', msg: RULES.LOCALHOST.msg });
    }
    if (isSql) {
      // RLS off (session-level)
      if (/\bSET\s+row_security\s*=\s*off\b/i.test(line) && !isSuppressed(sourceLines, i, 'RLS_OFF')) {
        violations.push({ file: relPosix, line: i + 1, rule: 'RLS_OFF', msg: RULES.RLS_OFF.msg });
      }
      // RLS disabled at table-level
      if (/\bDISABLE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(line) && !isSuppressed(sourceLines, i, 'RLS_OFF')) {
        violations.push({ file: relPosix, line: i + 1, rule: 'RLS_OFF', msg: RULES.RLS_OFF.msg });
      }
      // Track created tables (schema-qualified or plain)
      const mCreate = line.match(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"?([A-Za-z0-9_]+)"?\.)?"?([A-Za-z0-9_]+)"?(?=\s|\(|$)/i);
      if (mCreate) {
        const schema = (mCreate[1] || '').replace(/"/g, '').toLowerCase();
        const table = (mCreate[2] || '').replace(/"/g, '').toLowerCase();
        if (table) createdTables.push({ name: `${schema ? `${schema}.` : ''}${table}` });
      }
      // Track RLS enablement for created tables
      const mRls = line.match(/\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:"?([A-Za-z0-9_]+)"?\.)?"?([A-Za-z0-9_]+)"?(?=\s|\(|$)\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY\b/i);
      if (mRls) {
        const schema = (mRls[1] || '').replace(/"/g, '').toLowerCase();
        const table = (mRls[2] || '').replace(/"/g, '').toLowerCase();
        if (table) {
          const name = indexTableName(`${schema ? `${schema}.` : ''}${table}`);
          rlsEnabledTables.add(name);
        }
      }
      const mDisableRls = line.match(/\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:"?([A-Za-z0-9_]+)"?\.)?"?([A-Za-z0-9_]+)"?(?=\s|\(|$)\s+DISABLE\s+ROW\s+LEVEL\s+SECURITY\b/i);
      if (mDisableRls) {
        const schema = (mDisableRls[1] || '').replace(/"/g, '').toLowerCase();
        const table = (mDisableRls[2] || '').replace(/"/g, '').toLowerCase();
        const name = indexTableName(`${schema ? `${schema}.` : ''}${table}`);
        rlsEnabledTables.delete(name);
      }
      // Tenant/Org/Client/Sender id hard-coded literals (heuristic, SQL)
      // Require the field name itself (not just a substring on variables like v_client_id)
      // to reduce false positives while still catching inline literals. Allow scope_id-style
      // fields when paired with an objectives:allow TENANT_LITERAL comment (handled via suppression).
      if (/\b(tenant_id|client_id|organization_id|sender_id)\b\s*(=|,|::)\s*('?[0-9a-fA-F-]{36}'?|\d+)/i.test(line)) {
        if (!isSuppressed(sourceLines, i, 'TENANT_LITERAL')) {
          violations.push({ file: relPosix, line: i + 1, rule: 'TENANT_LITERAL', msg: RULES.TENANT_LITERAL.msg });
        }
      }
    } else {
      // Tenant/Org/Client/Sender id hard-coded literals (heuristic, JS/TS)
      if (/\b(tenant_id|client_id|organization_id|sender_id)\b\s*[:=]\s*['"][0-9a-fA-F-]{10,}['"]/i.test(line)
          && !isSuppressed(sourceLines, i, 'TENANT_LITERAL')) {
        violations.push({ file: relPosix, line: i + 1, rule: 'TENANT_LITERAL', msg: RULES.TENANT_LITERAL.msg });
      }
    }
  }
  if (isSql) {
    const activePolicies = new Map();
    const addPolicy = (table, policy) => {
      const key = indexTableName(table);
      if (!activePolicies.has(key)) activePolicies.set(key, new Set());
      activePolicies.get(key).add(normalizeSqlIdentifier(policy));
    };
    const removePolicy = (table, policy) => activePolicies.get(indexTableName(table))?.delete(normalizeSqlIdentifier(policy));
    for (const statement of stripSqlComments(content).split(';')) {
      const createPolicy = statement.match(new RegExp(
        `\\bCREATE\\s+POLICY\\s+(${sqlIdentifier})\\s+ON\\s+(?:ONLY\\s+)?(${qualifiedSqlIdentifierSource})`, 'i'
      ));
      if (createPolicy) addPolicy(qualifiedTableName(createPolicy[2]), createPolicy[1]);
      const dropPolicy = statement.match(new RegExp(
        `\\bDROP\\s+POLICY\\s+(?:IF\\s+EXISTS\\s+)?(${sqlIdentifier})\\s+ON\\s+(?:ONLY\\s+)?(${qualifiedSqlIdentifierSource})`, 'i'
      ));
      if (dropPolicy) removePolicy(qualifiedTableName(dropPolicy[2]), dropPolicy[1]);
    }
    for (const [table, policies] of activePolicies) if (policies.size) policyTables.add(table);
  }
  // Post-file SQL enforcement for ENABLE RLS on created tables
  if (/\.(sql)$/i.test(rel) && createdTables.length) {
    for (const t of createdTables) {
      const tName = t.name;
      const normalizedTable = indexTableName(tName);
      const serviceOnly = serviceOnlyTables.has(normalizedTable);
      const suppressed = /objectives:allow\s+RLS_MISSING\b/i.test(content);
      if (!suppressed && !serviceOnly && !rlsEnabledTables.has(normalizedTable)) {
        rlsMissing.push({
          file: relPosix,
          line: 1,
          rule: 'RLS_MISSING',
          msg: `${RULES.RLS_MISSING.msg} (${tName})`,
          table: tName,
          key: `${relPosix}|${tName}`,
        });
      }
      // Policy presence (non-fatal by default; suppress with objectives:allow POLICY_MISSING)
      const supPol = /objectives:allow\s+POLICY_MISSING\b/i.test(content);
      if (!serviceOnly && !policyTables.has(normalizedTable) && !supPol) {
          policyMissing.push({
            file: relPosix,
            line: 1,
            rule: 'POLICY_MISSING',
            msg: `${RULES.POLICY_MISSING.msg} (${tName})`,
            table: tName,
            key: `${relPosix}|${tName}`,
          });
        }
      }
    }
  }

// Historical migration files can repeat an idempotent CREATE or define a partition child.
// Once the live table is protected, keep the scanner focused on the current security state.
const activeRlsMissing = enforceRlsMissingLegacy
  ? rlsMissing.slice()
  : rlsMissing.filter((finding) => (
    !hasHistoricalProtection(finding.table, 'rls', migrationSecurityIndex, finding.file)
  ));
const activePolicyMissing = enforcePolicyMissingLegacy
  ? policyMissing.slice()
  : policyMissing.filter((finding) => (
    !hasHistoricalProtection(finding.table, 'policy', migrationSecurityIndex, finding.file)
  ));
rlsMissing.length = 0;
rlsMissing.push(...activeRlsMissing);
policyMissing.length = 0;
policyMissing.push(...activePolicyMissing);

if (baseline.exists && baseline.errors.length) {
  console.error('[objectives-lint] Invalid objectives baseline:');
  for (const error of baseline.errors) console.error(` - ${error}`);
  process.exit(1);
}

if (violations.length) {
  console.error('[objectives-lint] Violations found:');
  for (const v of violations) {
    const label = v.msg || v.rule;
    console.error(` - ${v.file}:${v.line}: [${v.rule}] ${label}`);
  }
  process.exit(1);
}

if (writeBaseline) {
  const expiresAt = process.env.OBJECTIVES_LINT_DEFAULT_EXPIRES_AT || '2027-03-29';
  const reason = process.env.OBJECTIVES_LINT_DEFAULT_REASON || 'Pending security review';
  const baselinePayload = {
    version: 2,
    generated_at: `${nowDate}T00:00:00.000Z`,
    rls_missing: uniqSorted(rlsMissing.map((item) => item.key)).map((key) => ({ key, expires_at: expiresAt, reason })),
    policy_missing: uniqSorted(policyMissing.map((item) => item.key)).map((key) => ({ key, expires_at: expiresAt, reason })),
  };
  fs.mkdirSync(path.dirname(baselineFile), { recursive: true });
  fs.writeFileSync(baselineFile, `${JSON.stringify(baselinePayload, null, 2)}\n`, 'utf8');
  console.log(`[objectives-lint] Baseline updated at ${path.relative(root, baselineFile)}`);
}

let hasErrors = false;

if (!enforceRlsMissingLegacy || !enforcePolicyMissingLegacy) {
  if (!baseline.exists && !allowMissingBaseline) {
    console.error(
      '[objectives-lint] Missing objectives baseline file. '
      + `Create ${path.relative(root, baselineFile)} or set OBJECTIVES_LINT_ALLOW_MISSING_BASELINE=1.`
    );
    process.exit(1);
  }
  if (!baseline.exists && allowMissingBaseline) {
    console.error('[objectives-lint] Baseline file missing; treating all findings as net-new (override enabled).');
  }
}
if (enforceRlsMissingLegacy) {
  if (rlsMissing.length) {
    console.error('[objectives-lint] RLS Missing (enforced):');
    for (const v of rlsMissing) {
      console.error(` - ${v.file}:${v.line}: [${v.rule}] ${v.msg}`);
    }
    hasErrors = true;
  }
} else {
  const rlsClassified = classifyFindings(rlsMissing, baseline.rls);
  console.error(
    `[objectives-lint] RLS Missing summary: baseline=${rlsClassified.baseline.length} net_new=${rlsClassified.netNew.length}`
  );
  if (rlsClassified.netNew.length) {
    for (const v of rlsClassified.netNew) {
      console.error(` - ${v.file}:${v.line}: [${v.rule}] ${v.msg}`);
    }
    if (netNewMode !== 'warn') hasErrors = true;
  }
}

if (enforcePolicyMissingLegacy) {
  if (policyMissing.length) {
    console.error('[objectives-lint] Policy Missing (enforced):');
    for (const v of policyMissing) {
      console.error(` - ${v.file}:${v.line}: [${v.rule}] ${v.msg}`);
    }
    hasErrors = true;
  }
} else {
  const policyClassified = classifyFindings(policyMissing, baseline.policy);
  console.error(
    `[objectives-lint] Policy Missing summary: baseline=${policyClassified.baseline.length} net_new=${policyClassified.netNew.length}`
  );
  if (policyClassified.netNew.length) {
    for (const v of policyClassified.netNew) {
      console.error(` - ${v.file}:${v.line}: [${v.rule}] ${v.msg}`);
    }
    if (netNewMode !== 'warn') hasErrors = true;
  }
}

if (hasErrors) {
  process.exit(1);
}

console.log('[objectives-lint] OK - no objective violations detected');
