'use strict';

const { readFileSync } = require('node:fs');
const { git, targetBase } = require('./target-policy.cjs');

const budgetFile = '.github/test-budgets.json';
const kinds = new Set(['unit', 'component', 'integration', 'pgtap', 'browser']);
const maxSeedDays = 30;
const dayMs = 86_400_000;

function readEntries(source) {
  const rows = JSON.parse(source);
  if (!Array.isArray(rows)) throw new Error('Expected a JSON array');

  const entries = new Map();
  for (const [index, row] of rows.entries()) {
    const { test, kind, measured_s, cap_s, expires } = row ?? {};
    const date = Date.parse(expires);
    if (typeof test !== 'string' || test.trim() !== test || !test ||
        !kinds.has(kind) || !Number.isFinite(cap_s) || cap_s <= 0 ||
        !Number.isFinite(measured_s) || measured_s <= cap_s ||
        typeof expires !== 'string' || !Number.isFinite(date) ||
        new Date(date).toISOString().slice(0, 10) !== expires) {
      throw new Error(`Invalid budget at entry ${index + 1}`);
    }
    const key = JSON.stringify([kind, test]);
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

  for (const [key, { test, kind, measured_s, cap_s, expires }] of current) {
    const name = `${kind}: ${test}`;
    if (expires < today) throw new Error(`Expired budget (${expires}) for ${name}`);

    if (base === null) {
      if (expires > latestSeedExpiry) throw new Error(`Seed budget exceeds 30 days for ${name}`);
      continue;
    }

    const previous = base.get(key);
    if (!previous) throw new Error(`Added budget for ${name}`);
    if (measured_s !== previous.measured_s || cap_s !== previous.cap_s || expires > previous.expires) {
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
