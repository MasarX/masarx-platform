'use strict';

const fs = require('node:fs');

const PACKAGES = Object.freeze([
  'masarx-platform-console',
  'masarx-platform-console-v2',
  'masarx-platform-portal',
  'masarx-platform-landing',
  'masarx-platform-migrate',
]);

const PROTECTED_TAGS = new Set([
  'latest',
  'dev',
  'staging',
  'prod',
  'buildcache',
]);

const DEFAULT_POLICY = Object.freeze({
  keepTagged: 10,
  minTaggedAgeDays: 7,
  minUntaggedAgeDays: 2,
});

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const API_BASE = 'https://api.github.com';
const API_VERSION = '2022-11-28';
const PER_PAGE = 100;
const MAX_PAGES = 50;
const REQUEST_TIMEOUT_MS = 15_000;

function parsePositiveInt(value, name) {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return value;
}

function parseTimestampMs(version) {
  const createdRaw = version?.created_at;
  const updatedRaw = version?.updated_at;
  const createdMs = typeof createdRaw === 'string' ? Date.parse(createdRaw) : Number.NaN;
  const updatedMs = typeof updatedRaw === 'string' ? Date.parse(updatedRaw) : Number.NaN;

  if (Number.isNaN(createdMs) && Number.isNaN(updatedMs)) {
    throw new Error(`Package version ${version?.id ?? 'unknown'} has no valid timestamp`);
  }
  if (Number.isNaN(updatedMs)) return createdMs;
  if (Number.isNaN(createdMs)) return updatedMs;
  return Math.max(createdMs, updatedMs);
}

function extractTags(version) {
  const raw = version?.metadata?.container?.tags;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new Error(`Package version ${version?.id ?? 'unknown'} has invalid container tags metadata`);
  }
  return raw.filter((tag) => typeof tag === 'string' && tag.length > 0);
}

function isProtectedTag(tag) {
  return PROTECTED_TAGS.has(tag.toLowerCase());
}

function selectVersionsForPruning(versions, options = {}) {
  if (!Array.isArray(versions)) {
    throw new Error('versions must be an array');
  }

  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new Error('nowMs must be a finite timestamp');
  }

  const keepTagged = parsePositiveInt(
    options.keepTagged ?? DEFAULT_POLICY.keepTagged,
    'keepTagged',
  );
  const minTaggedAgeDays = parsePositiveInt(
    options.minTaggedAgeDays ?? DEFAULT_POLICY.minTaggedAgeDays,
    'minTaggedAgeDays',
  );
  const minUntaggedAgeDays = parsePositiveInt(
    options.minUntaggedAgeDays ?? DEFAULT_POLICY.minUntaggedAgeDays,
    'minUntaggedAgeDays',
  );

  const minTaggedAgeMs = minTaggedAgeDays * MS_PER_DAY;
  const minUntaggedAgeMs = minUntaggedAgeDays * MS_PER_DAY;

  const normalized = versions.map((version) => {
    const id = version?.id;
    if (!Number.isInteger(id) || id <= 0) {
      throw new Error(`Invalid package version id: ${String(id)}`);
    }
    const effectiveMs = parseTimestampMs(version);
    const tags = extractTags(version);
    return {
      id,
      name: typeof version.name === 'string' ? version.name : '',
      tags,
      created_at: version.created_at ?? null,
      updated_at: version.updated_at ?? null,
      effectiveMs,
      ageMs: Math.max(0, nowMs - effectiveMs),
    };
  });

  // Sort newest first; break ties deterministically by higher numeric id first.
  normalized.sort((a, b) => (b.effectiveMs - a.effectiveMs) || (b.id - a.id));

  const keep = [];
  const prune = [];
  let keptNonProtectedTagged = 0;

  for (const item of normalized) {
    if (item.tags.some(isProtectedTag)) {
      keep.push({ ...item, reason: 'protected-tag' });
      continue;
    }

    if (item.tags.length > 0) {
      if (keptNonProtectedTagged < keepTagged) {
        keptNonProtectedTagged += 1;
        keep.push({ ...item, reason: 'recent-tagged-rank' });
      } else if (item.ageMs < minTaggedAgeMs) {
        keep.push({ ...item, reason: 'within-tagged-age-window' });
      } else {
        prune.push({ ...item, reason: 'excess-old-tagged' });
      }
      continue;
    }

    // Untagged dangling manifest.
    if (item.ageMs < minUntaggedAgeMs) {
      keep.push({ ...item, reason: 'within-untagged-age-window' });
    } else {
      prune.push({ ...item, reason: 'stale-untagged' });
    }
  }

  // Never delete the final remaining version of a package (GitHub Packages API rejects it).
  if (normalized.length > 0 && keep.length === 0 && prune.length > 0) {
    const newest = prune.shift();
    keep.push({ ...newest, reason: 'last-remaining-version' });
  }

  return { keep, prune };
}

function createApiHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': API_VERSION,
    'User-Agent': 'masarx-ghcr-retention',
  };
}

async function listPackageVersions({ org, packageName, token, fetchImpl = fetch, apiBase = API_BASE }) {
  const encodedOrg = encodeURIComponent(org);
  const encodedPkg = encodeURIComponent(packageName);
  const allVersions = [];

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const url = `${apiBase}/orgs/${encodedOrg}/packages/container/${encodedPkg}/versions?per_page=${PER_PAGE}&page=${page}&state=active`;
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: createApiHeaders(token),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (response.status === 404 && page === 1) {
      return { versions: [], missing: true };
    }
    if (!response.ok) {
      throw new Error(
        `Failed to list versions for ${org}/${packageName} (page ${page}): HTTP ${response.status}`,
      );
    }

    const batch = await response.json();
    if (!Array.isArray(batch)) {
      throw new Error(`Unexpected non-array response listing ${org}/${packageName} (page ${page})`);
    }
    allVersions.push(...batch);

    if (batch.length < PER_PAGE) {
      return { versions: allVersions, missing: false };
    }
  }

  throw new Error(
    `Exceeded pagination safety cap (${MAX_PAGES} pages) listing ${org}/${packageName}`,
  );
}

async function deletePackageVersion({ org, packageName, versionId, token, fetchImpl = fetch, apiBase = API_BASE }) {
  const encodedOrg = encodeURIComponent(org);
  const encodedPkg = encodeURIComponent(packageName);
  const url = `${apiBase}/orgs/${encodedOrg}/packages/container/${encodedPkg}/versions/${encodeURIComponent(String(versionId))}`;
  const response = await fetchImpl(url, {
    method: 'DELETE',
    headers: createApiHeaders(token),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (response.status !== 204) {
    throw new Error(
      `Failed to delete ${org}/${packageName} version ${versionId}: HTTP ${response.status}`,
    );
  }
}

async function runRetention({
  org,
  token,
  dryRun = true,
  packages = PACKAGES,
  policy = DEFAULT_POLICY,
  nowMs = Date.now(),
  fetchImpl = fetch,
  apiBase = API_BASE,
  logger = console,
}) {
  if (typeof org !== 'string' || !/^[A-Za-z0-9-]+$/.test(org)) {
    throw new Error('GHCR_ORG must be a valid GitHub organization name');
  }
  if (typeof token !== 'string' || token.trim().length === 0) {
    throw new Error('GITHUB_TOKEN is required');
  }
  if (typeof dryRun !== 'boolean') {
    throw new Error('dryRun must be a boolean');
  }

  const allowed = new Set(PACKAGES);
  for (const pkg of packages) {
    if (!allowed.has(pkg)) {
      throw new Error(`Refusing to prune unapproved package: ${pkg}`);
    }
  }

  const results = [];
  const errors = [];

  for (const packageName of packages) {
    const listed = await listPackageVersions({
      org,
      packageName,
      token,
      fetchImpl,
      apiBase,
    });

    if (listed.missing) {
      logger.log(`[ghcr-retention] ${org}/${packageName}: not found (404), skipped`);
      results.push({
        packageName,
        missing: true,
        total: 0,
        kept: 0,
        pruned: 0,
        deleted: 0,
        errors: 0,
      });
      continue;
    }

    const { keep, prune } = selectVersionsForPruning(listed.versions, {
      ...policy,
      nowMs,
    });

    let deleted = 0;
    let packageErrors = 0;

    for (const candidate of prune) {
      const tagSummary = candidate.tags.length > 0 ? candidate.tags.join(',') : '<untagged>';
      if (dryRun) {
        logger.log(
          `[ghcr-retention] [dry-run] would delete ${packageName} id=${candidate.id} tags=${tagSummary} reason=${candidate.reason}`,
        );
        continue;
      }

      try {
        await deletePackageVersion({
          org,
          packageName,
          versionId: candidate.id,
          token,
          fetchImpl,
          apiBase,
        });
        deleted += 1;
        logger.log(
          `[ghcr-retention] deleted ${packageName} id=${candidate.id} tags=${tagSummary} reason=${candidate.reason}`,
        );
      } catch (err) {
        packageErrors += 1;
        errors.push(err instanceof Error ? err.message : String(err));
        logger.error(`[ghcr-retention] ERROR: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    results.push({
      packageName,
      missing: false,
      total: listed.versions.length,
      kept: keep.length,
      pruned: prune.length,
      deleted,
      errors: packageErrors,
    });
  }

  return { dryRun, org, results, errors };
}

function formatSummaryMarkdown(report) {
  const mode = report.dryRun ? 'DRY-RUN (no deletions)' : 'LIVE (pruned)';
  const lines = [
    `## GHCR Package Retention (${mode})`,
    '',
    `Organization: \`${report.org}\``,
    '',
    '| Package | Status | Total | Kept | Eligible | Deleted | Errors |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const row of report.results) {
    const status = row.missing ? 'not found (404)' : row.errors > 0 ? 'error' : 'ok';
    lines.push(
      `| \`${row.packageName}\` | ${status} | ${row.total} | ${row.kept} | ${row.pruned} | ${row.deleted} | ${row.errors} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

function parseDryRunEnv(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error(`DRY_RUN must be explicitly "true" or "false" (received ${JSON.stringify(raw)})`);
}

async function main() {
  const org = process.env.GHCR_ORG || 'MasarX';
  const token = process.env.GITHUB_TOKEN || '';
  const dryRun = parseDryRunEnv(process.env.DRY_RUN ?? 'true');

  const report = await runRetention({ org, token, dryRun });
  const summary = formatSummaryMarkdown(report);
  console.log(summary);

  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`, 'utf8');
  }

  if (report.errors.length > 0) {
    throw new Error(`GHCR retention completed with ${report.errors.length} deletion error(s)`);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[ghcr-retention] FATAL: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}

module.exports = {
  DEFAULT_POLICY,
  PACKAGES,
  PROTECTED_TAGS,
  deletePackageVersion,
  formatSummaryMarkdown,
  listPackageVersions,
  parseDryRunEnv,
  runRetention,
  selectVersionsForPruning,
};
