#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

const DEFAULT_RELATIVE_PATH = path.join('config', 'ci', 'ui-flake-quarantine.json');
const MAX_QUARANTINE_ENTRIES = 10;
const MAX_EXPIRY_DAYS = 14;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const BUG_REF_RE = /^(?:#\d+|https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d+)$/;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function normalizeString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function hasFlakeProof(proof) {
  if (typeof proof === 'string') {
    return /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/[1-9]\d*(?:\/(?:attempts|job)\/[1-9]\d*)?$/.test(proof);
  }
  return typeof proof?.passed_sha === 'string' && /^[a-f0-9]{40}$/.test(proof.passed_sha)
    && proof.passed_sha === proof.failed_sha;
}

const protectedCategory = /(?:^|-)(?:security|auth(?:entication|orization)?|rls|migrations?|privacy|billing|release-?gate|critical-?path|concurrency|safety)(?:-|$)/;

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
  const testId = normalizeString(entry.test_id);
  const category = normalizeString(entry.category).toLowerCase().replace(/[ _]+/g, '-');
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
  if (!testId) errors.push(`entries[${index}].test_id is required.`);
  if (!category) errors.push(`entries[${index}].category is required.`);
  else if (!/^[a-z][a-z0-9-]*$/.test(category) || protectedCategory.test(category)) {
    errors.push(`entries[${index}].category is protected or invalid.`);
  }
  if (!hasFlakeProof(entry.flake_proof)) {
    errors.push(`entries[${index}].flake_proof must link a CI run or show a pass and failure on the same SHA.`);
  }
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
  const nowMs = new Date(now).getTime();
  if (!Number.isFinite(nowMs)) errors.push('Invalid quarantine evaluation time.');
  if (addedDate && nowMs < addedDate.getTime()) errors.push(`entries[${index}].added_at is in the future.`);
  if (burnDownDate) {
    const expiryEndMs = burnDownDate.getTime() + MS_PER_DAY - 1;
    if (nowMs > expiryEndMs) {
      errors.push(`entries[${index}] expired after ${burnDownBy} (UTC).`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    entry: {
      spec_pattern: specPattern,
      test_id: testId,
      category,
      flake_proof: entry.flake_proof,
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

function validateEntries(source, options, label = DEFAULT_RELATIVE_PATH) {
  const entries = [];
  const errors = [];
  const ids = new Set();
  if (!Array.isArray(source)) return { entries, errors: [`"entries" in ${label} must be an array.`] };
  if (source.length > MAX_QUARANTINE_ENTRIES) {
    errors.push(`${label} has ${source.length} entries; maximum allowed is ${MAX_QUARANTINE_ENTRIES}.`);
  }
  for (const [index, item] of source.entries()) {
    const { entry, errors: rowErrors } = normalizeEntry(item, index, options);
    errors.push(...rowErrors);
    if (!entry) continue;
    if (ids.has(entry.test_id)) errors.push(`Duplicate quarantine test_id: ${entry.test_id}`);
    ids.add(entry.test_id);
    entries.push(entry);
  }
  return { entries, errors };
}

// A runner ID includes its project/leg. Never turn a whole file or a glob into a failure waiver.
function evaluateQuarantinedExecution(source, executionResults, { now = new Date() } = {}) {
  const { entries, errors } = validateEntries(source, { now });
  const report = [];
  if (!Array.isArray(executionResults)) errors.push('Execution results must be an array.');
  if (errors.length) return { blocking: true, errors, report };

  const pending = new Map(entries.map(entry => [entry.test_id, entry]));
  const seen = new Set();
  for (const result of executionResults) {
    const id = normalizeString(result?.test_id);
    if (!id || seen.has(id)) {
      errors.push(`Missing or duplicate execution test_id: ${id}`);
      continue;
    }
    seen.add(id);
    if (!['passed', 'failed'].includes(result.status)) {
      errors.push(`No terminal pass or failure for ${id}`);
      continue;
    }
    const entry = pending.get(id);
    if (!entry) {
      if (result.status === 'failed') errors.push(`Unquarantined failure: ${id}`);
      continue;
    }
    if (result.file !== entry.spec_pattern) {
      errors.push(`Wrong file for ${id}`);
      continue;
    }
    pending.delete(id);
    report.push({
      test_id: id, file: result.file, status: result.status, bug: entry.bug, owner: entry.owner,
      expires: entry.burn_down_by, removal_candidate: result.status === 'passed',
    });
  }
  for (const id of pending.keys()) errors.push(`Missing execution: ${id}`);
  return { blocking: errors.length > 0, errors, report };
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
  const { entries, errors } = validateEntries(rawPayload?.entries, options, relativePath);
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
  evaluateQuarantinedExecution,
  loadUiFlakeQuarantine,
  normalizeEntry,
};
