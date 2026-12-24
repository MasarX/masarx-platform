'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');

// The reviewed boundary is the a27723bf91d7 migration tree. Migrations are
// append-only, so later files are ignored and the digest pins the older ones.
const boundary = '20261217102914';
const contractDigest = '80ab0c0d88adc51c4f97ecd193b8daa30dd74d942e3cd6fbaffc0fa8fe418d10';
const versionDigest = 'c7ebd1aedd2e5c10e50ff69f6d73476dad2db90032bd8d595dd4f55ccc4d79f9';
const latest = '20261204054842';
const baselineCount = 3389;
const additions = 32;
const routineCount = 16;
const sha256 = value => createHash('sha256').update(value).digest('hex');

function requireMatch(condition) {
  if (!condition) throw new Error('Recovery evidence unavailable');
}

function git(...args) {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    env: { PATH: process.env.PATH, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
  });
}

function inventory(names) {
  const versions = names.map(name => /^([0-9]{10}(?:[0-9]{2}){0,2})_\w+\.sql$/.exec(name)?.[1]);
  requireMatch(versions.every(Boolean) && new Set(versions).size === baselineCount + additions);
  const baseline = versions.sort().slice(0, baselineCount);
  requireMatch(versions.length === baselineCount + additions && baseline.at(-1) === latest &&
    sha256(baseline.join(',')) === versionDigest);
  return baseline;
}

// Read only the dollar-quoted bodies in the pinned files. Never run migration SQL.
function bodies(source) {
  const matches = [...source.matchAll(/^CREATE (?:OR REPLACE )?FUNCTION ([\w.]+)\([^;]*?\bAS\s+(\$\w*\$)([\s\S]*?)\2;/gim)];
  requireMatch(matches.length === (source.match(/^CREATE (?:OR REPLACE )?FUNCTION /gim) || []).length);
  return matches.map(([, name, , body]) => [name, body]);
}

function replaceOnce(body, before, after) {
  requireMatch(before && after && body.split(before).length === 2);
  return body.replace(before, () => after);
}

function definitions(read) {
  const expected = {};
  for (const [version, names] of [
    ['202605140230', ['resolve_organization_id_strict']],
    ['20261114121100', ['purge_log_retention_v1']],
    ['20261123047000', ['try_start_outbound_wake_v1']],
    ['20261123047350', ['outbound_wake_relay_state_v1', 'run_outbound_wake_sweep_v1']],
    ['20261123047400', ['sql_transport_headers_v1', 'dispatch_api_request_v1', 'call_api', 'call_api_wait', 'check_async_response']],
    ['20261123047500', ['handoff_outbound_call_to_edge_v1', 'dispatch_outbound_call_inline']],
    ['20261123047700', ['post_outbound_wake_v1', 'try_post_inline_outbound_wake_v1', 'try_start_inline_outbound_wake_v1']],
    ['20261204054842', ['enqueue_label_renderer_edge_v1']],
  ]) {
    const routines = bodies(read(version));
    for (const name of names) {
      const key = (name.startsWith('try_start_') ? 'api.' : 'public.') + name;
      const found = routines.filter(([qualified]) => qualified === key);
      requireMatch(found.length === 1);
      expected[key] = found[0][1];
    }
  }

  // 20261123047700 re-created two routines by editing their catalog definitions.
  const patch = read('20261123047700');
  const oldPost = patch.match(/v_post CONSTANT text := \$old\$([\s\S]*?)\$old\$/)[1];
  const newPost = patch.match(/EXECUTE replace\(v_definition, v_post, '([^']+)'\)/)[1];
  const handoff = patch.match(/v_handoff CONSTANT text := \$old\$([\s\S]*?)\$old\$/)[1];
  const wake = patch.match(/v_wake CONSTANT text := \$new\$([\s\S]*?)\$new\$/)[1];
  const sweep = 'public.run_outbound_wake_sweep_v1';
  const inline = 'public.dispatch_outbound_call_inline';
  expected[sweep] = replaceOnce(expected[sweep], oldPost, newPost);
  expected[inline] = replaceOnce(expected[inline], handoff, handoff + wake);
  return Object.fromEntries(Object.entries(expected).map(([name, source]) => [name, sha256(source)]));
}

function versionAvailable(version) {
  if (version === 'unavailable') return false;
  requireMatch(typeof version === 'string' && /^\d{1,3}\.\d{1,3}(?:\.\d{1,3})?$/.test(version));
  return true;
}

function binding(env) {
  const [project, primary, net, cron, ...extra] = (env.DEV_RECOVERY_BINDING || '').split(':');
  requireMatch(!extra.length && /^[a-z]{20}$/.test(env.SUPABASE_PROJECT_REF) &&
    project === sha256(env.SUPABASE_PROJECT_REF) && /^[a-f0-9]{64}$/.test(primary));
  versionAvailable(net);
  versionAvailable(cron);
  return { primary, net, cron };
}

// Only the direct needs output from the environment-free job can establish
// scope. The independent approval of the binding remains an operator check.
function custody(env) {
  requireMatch(env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.GITHUB_REF === 'refs/heads/main' &&
    env.DIAGNOSTIC_MODE === 'recovery-report' && env.GITHUB_RUN_ATTEMPT === '1' &&
    /^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID) && /^[0-9a-f]{40}$/.test(env.GITHUB_SHA) &&
    env.RECOVERY_PREFLIGHT_RESULT === 'success' &&
    env.RECOVERY_SCOPE_PROOF === `absent:${env.GITHUB_RUN_ID}:${env.GITHUB_RUN_ATTEMPT}:${env.GITHUB_SHA}`);
  binding(env);
}

function prepare(env) {
  const { net, cron } = binding(env);
  requireMatch(git('rev-parse', 'HEAD').trim() === env.GITHUB_SHA);
  const names = git('ls-tree', '-z', '--name-only', 'HEAD:supabase/migrations').split('\0');
  return {
    ...frozenContract(names, name => git('show', 'HEAD:supabase/migrations/' + name)),
    net, cron, endpoint: sha256('https://' + env.SUPABASE_PROJECT_REF + '.supabase.co/functions/v1/api-caller'),
  };
}

// Later migrations must not stop the comparison. Any change at or before the
// boundary, including a body or file name, still does.
function frozenContract(names, readFile) {
  const contract = sourceContract(
    names.filter(name => name.endsWith('.sql') && name.split('_')[0] <= boundary), readFile);
  requireMatch(sha256(JSON.stringify(contract)) === contractDigest);
  return contract;
}

function sourceContract(names, readFile) {
  const versions = inventory(names);
  const read = version => readFile(names.find(name => name.startsWith(version + '_')));
  const hashes = definitions(read);
  requireMatch(Object.keys(hashes).length === routineCount);
  // The closeout migration already pins its six predecessor bodies.
  const closeout = [...read('20261205143605').matchAll(/\('(public\.\w+\([\w,]+\))', '([a-f0-9]{64})'\)/g)];
  requireMatch(closeout.length === 6);
  const addedFiles = names.filter(name => name.split('_')[0] > latest);
  const pending = addedFiles.flatMap(name => bodies(readFile(name)));
  requireMatch(pending.length === 74);
  // These two replacements retain their old bodies. Check the purge defaults
  // separately and check the departure implementation behind its unchanged API.
  const changed = pending.filter(([name]) => !['public.purge_log_retention_v1', 'api.ui_confirm_route_run_departure_v1'].includes(name));
  return {
    versions, hashes, actors: addedFiles.map(name => 'migration:' + name),
    closeout: Object.fromEntries(closeout.map(([, signature, digest]) => [signature, digest])),
    changed: changed.map(([name, source]) => ({ name, digest: sha256(source) })),
  };
}

// A positional result cannot smuggle extra or duplicate object keys into the summary.
function validate(input, expected) {
  requireMatch(input.length < 256 &&
    /^\[\d+, "[0-9]{14}", (?:true|false), (?:true|false), \d+, \d+(?:, (?:true|false)){5}\]\n$/.test(input));
  const [count, version, history, signatures, definitionsMatched, grantsMatched,
    catalog, membership, netMatch, cronMatch, wake] = JSON.parse(input);
  requireMatch(count > 0 && count <= baselineCount + additions + 1 && version === latest &&
    (!history || count === baselineCount) && definitionsMatched <= routineCount && grantsMatched <= routineCount);
  const netAvailable = versionAvailable(expected.net);
  const cronAvailable = versionAvailable(expected.cron);
  requireMatch((netAvailable || !netMatch) && (cronAvailable || !cronMatch));
  return {
    version_count: count, latest_version: version, history_matches: history, signatures_match: signatures,
    definitions_match: definitionsMatched === routineCount, grants_match: grantsMatched === routineCount,
    catalog_matches: catalog, extension_membership_matches: membership,
    pg_net_version_available: netAvailable, pg_cron_version_available: cronAvailable,
    pg_net_version_verified: netMatch, pg_cron_version_verified: cronMatch, wake_matches: wake,
  };
}

if (require.main === module) {
  try {
    switch (process.argv[2]) {
      case 'custody':
        custody(process.env);
        break;
      case 'prepare':
        console.log(JSON.stringify(prepare(process.env)));
        break;
      case 'primary':
        requireMatch(binding(process.env).primary === sha256(process.env.RECOVERY_POOLER));
        break;
      case 'validate':
        console.log(JSON.stringify(validate(readFileSync(0, 'utf8'), JSON.parse(process.env.RECOVERY_EXPECTED))));
        break;
      default:
        process.exitCode = 1;
    }
  } catch {
    process.exitCode = 1;
  }
}

module.exports = { binding, definitions, frozenContract, inventory, sourceContract, validate };
