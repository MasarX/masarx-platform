#!/usr/bin/env node
/* eslint-disable no-console */
const fs = require('fs');
const path = require('path');

const DEFAULT_RELATIVE_PATH = path.join('config', 'ci', 'ui-flake-quarantine.json');
const MAX_QUARANTINE_ENTRIES = 10;
const MAX_EXPIRY_DAYS = 14;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const BUG_REF_RE = /^(?:#\d+|https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d+)$/;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function normalizeString(value) {
  return String(value || '').trim();
}

function parseUtcDate(value) {
  if (!ISO_DATE_RE.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(date.getTime()) ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

function normalizeEntry(entry, index, { now = new Date() } = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return {
      valid: false,
      errors: [`entries[${index}] must be an object.`],
      entry: null,
    };
  }
  const specPattern = normalizeString(entry.spec_pattern);
  const owner = normalizeString(entry.owner);
  const reason = normalizeString(entry.reason);
  const bug = normalizeString(entry.bug);
  const addedAt = normalizeString(entry.added_at);
  const burnDownBy = normalizeString(entry.burn_down_by);
  const stageScope = Array.isArray(entry.stage_scope)
    ? entry.stage_scope.map((value) => normalizeString(value)).filter(Boolean)
    : [];
  const packs = Array.isArray(entry.packs)
    ? entry.packs.map((value) => normalizeString(value)).filter(Boolean)
    : [];
  const errors = [];
  if (!specPattern) errors.push(`entries[${index}].spec_pattern is required.`);
  if (!owner) errors.push(`entries[${index}].owner is required.`);
  if (!reason) errors.push(`entries[${index}].reason is required.`);
  if (!bug) {
    errors.push(`entries[${index}].bug is required.`);
  } else if (!BUG_REF_RE.test(bug)) {
    errors.push(`entries[${index}].bug must reference a GitHub issue (#123 or full issue URL).`);
  }
  if (!addedAt) errors.push(`entries[${index}].added_at is required.`);
  if (!burnDownBy) errors.push(`entries[${index}].burn_down_by is required.`);

  const addedDate = addedAt ? parseUtcDate(addedAt) : null;
  const burnDownDate = burnDownBy ? parseUtcDate(burnDownBy) : null;
  if (addedAt && !addedDate) {
    errors.push(`entries[${index}].added_at must be a valid YYYY-MM-DD UTC date.`);
  }
  if (burnDownBy && !burnDownDate) {
    errors.push(`entries[${index}].burn_down_by must be a valid YYYY-MM-DD UTC date.`);
  }
  if (addedDate && burnDownDate) {
    const spanDays = (burnDownDate.getTime() - addedDate.getTime()) / MS_PER_DAY;
    if (spanDays < 0) {
      errors.push(`entries[${index}].burn_down_by must not precede added_at.`);
    } else if (spanDays > MAX_EXPIRY_DAYS) {
      errors.push(`entries[${index}].burn_down_by exceeds ${MAX_EXPIRY_DAYS}-day maximum expiry from added_at.`);
    }
  }
  if (burnDownDate) {
    const expiryEndMs = burnDownDate.getTime() + MS_PER_DAY - 1;
    const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
    if (nowMs > expiryEndMs) {
      errors.push(`entries[${index}] expired after ${burnDownBy} (UTC).`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    entry: {
      spec_pattern: specPattern,
      owner,
      reason,
      bug,
      added_at: addedAt,
      burn_down_by: burnDownBy,
      stage_scope: stageScope,
      packs,
    },
  };
}

function loadUiFlakeQuarantine(
  repoRoot = process.cwd(),
  relativePath = DEFAULT_RELATIVE_PATH,
  options = {},
) {
  const absolutePath = path.resolve(repoRoot, relativePath);
  if (!fs.existsSync(absolutePath)) {
    return {
      path: absolutePath,
      version: '',
      entries: [],
      valid: false,
      errors: [`Missing UI flake quarantine manifest: ${relativePath}`],
    };
  }

  let rawPayload = null;
  try {
    rawPayload = JSON.parse(fs.readFileSync(absolutePath, 'utf8'));
  } catch (error) {
    return {
      path: absolutePath,
      version: '',
      entries: [],
      valid: false,
      errors: [`Invalid JSON in ${relativePath}: ${error.message}`],
    };
  }

  const version = normalizeString(rawPayload?.version);
  const entries = [];
  const errors = [];
  if (!Array.isArray(rawPayload?.entries)) {
    errors.push(`"entries" in ${relativePath} must be an array.`);
  }
  const sourceEntries = Array.isArray(rawPayload?.entries) ? rawPayload.entries : [];
  if (sourceEntries.length > MAX_QUARANTINE_ENTRIES) {
    errors.push(
      `${relativePath} has ${sourceEntries.length} entries; maximum allowed is ${MAX_QUARANTINE_ENTRIES}.`,
    );
  }
  for (const [index, item] of sourceEntries.entries()) {
    const normalized = normalizeEntry(item, index, options);
    if (normalized.entry) entries.push(normalized.entry);
    errors.push(...normalized.errors);
  }
  if (!version) {
    errors.push(`Missing "version" in ${relativePath}.`);
  }

  return {
    path: absolutePath,
    version,
    entries,
    valid: errors.length === 0,
    errors,
  };
}

if (require.main === module) {
  const report = loadUiFlakeQuarantine();
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exit(report.valid ? 0 : 1);
}

module.exports = {
  DEFAULT_RELATIVE_PATH,
  MAX_EXPIRY_DAYS,
  MAX_QUARANTINE_ENTRIES,
  loadUiFlakeQuarantine,
  normalizeEntry,
};
