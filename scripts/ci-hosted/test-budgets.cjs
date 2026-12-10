'use strict';

const { readFileSync } = require('node:fs');
const { git, targetBase } = require('./target-policy.cjs');

const budgetFile = '.github/test-budgets.json';
const kinds = new Set(['unit', 'component', 'integration', 'pgtap', 'browser']);
const caseIdentity = /^[\w./-]+ :: .+$/;
const pgtapIdentity = /^supabase\/tests\/pgtap\/[\w.-]+\.sql$/;
const timeoutIdentity = /^[\w./-]+:[1-9]\d* :: .+$/;
const maxSeedDays = 30;
const dayMs = 86_400_000;

function readEntries(source) {
  const rows = JSON.parse(source);
  if (!Array.isArray(rows)) throw new Error('Expected a JSON array');

  const entries = new Map();
  for (const [index, row] of rows.entries()) {
    const { test, kind, metric = 'runtime', scope, measured_s, configured_s, expression, cap_s, expires, issue } = row ?? {};
    const date = Date.parse(expires);
    if (typeof test !== 'string' || test.trim() !== test || !test ||
        !kinds.has(kind) || !Number.isFinite(cap_s) || cap_s <= 0 ||
        typeof expires !== 'string' || !Number.isFinite(date) ||
        new Date(date).toISOString().slice(0, 10) !== expires) {
      throw new Error(`Invalid budget at entry ${index + 1}`);
    }
    if (!Number.isSafeInteger(issue) || issue < 1) {
      throw new Error(`Invalid budget issue at entry ${index + 1} for ${test}. Expected a positive Bug issue number.`);
    }
    const runtimeIdentity = kind === 'pgtap' ? scope === 'file' && pgtapIdentity.test(test)
      : scope === 'case' && caseIdentity.test(test);
    const runtime = metric === 'runtime' && runtimeIdentity && Number.isFinite(measured_s) && measured_s > cap_s &&
      configured_s === undefined && expression === undefined;
    const timeout = metric === 'timeout' && timeoutIdentity.test(test) && measured_s === undefined && scope === undefined &&
      (expression === undefined
        ? Number.isFinite(configured_s) && configured_s > cap_s
        : configured_s === undefined && typeof expression === 'string' && expression.trim().length > 0);
    if (!runtime && !timeout) throw new Error(`Invalid ${metric} budget at entry ${index + 1}`);

    const key = JSON.stringify([kind, metric, test]);
    if (entries.has(key)) throw new Error(`Duplicate budget for ${kind}: ${test}`);
    entries.set(key, row);
  }
  return entries;
}

function validateBudgets(candidateSource, baseSource, today) {
  const current = readEntries(candidateSource);
  const base = baseSource === null ? null : readEntries(baseSource);
  const latestSeedExpiry = new Date(Date.parse(today) + maxSeedDays * dayMs)
    .toISOString().slice(0, 10);

  for (const [key, entry] of current) {
    const { test, kind, metric = 'runtime', expires } = entry;
    const name = `${kind} ${metric}: ${test}`;
    if (expires < today) throw new Error(`Expired budget (${expires}) for ${name}`);

    if (base === null) {
      if (expires > latestSeedExpiry) throw new Error(`Seed budget exceeds 30 days for ${name}`);
      continue;
    }

    const previous = base.get(key);
    if (!previous) throw new Error(`Added budget for ${name}`);
    const measurementChanged = ['scope', 'measured_s', 'configured_s', 'expression', 'cap_s']
      .some(field => entry[field] !== previous[field]);
    if (measurementChanged || expires > previous.expires) {
      throw new Error(`Budget measurements changed or expiry extended for ${name}`);
    }
  }
  return current.size;
}

if (require.main === module) {
  try {
    const candidate = readFileSync(budgetFile, 'utf8');
    const base = targetBase();
    const baseFile = git(['ls-tree', '--name-only', base, '--', budgetFile])
      ? git(['show', `${base}:${budgetFile}`])
      : null;
    const count = validateBudgets(candidate, baseFile, new Date().toISOString().slice(0, 10));
    console.log(`Checked ${count} test budgets`);
  } catch (error) {
    console.error(`${budgetFile}: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { validateBudgets };
