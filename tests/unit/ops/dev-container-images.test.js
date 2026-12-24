const { spawnSync } = require('node:child_process');
const { createHash, createHmac, randomBytes, webcrypto } = require('node:crypto');
const { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { once } = require('node:events');
const { parse } = require('yaml');

const repo = resolve(__dirname, '../../..');
const imageDir = join(repo, 'config/ops/images/dev-runtime');
const commit = 'a'.repeat(40);
const nightlyRef = 'MasarX/masarx-platform/.github/workflows/nightly.yml@refs/heads/main';
const next = 'b'.repeat(40);
const sha256 = value => 'sha256:' + createHash('sha256').update(value).digest('hex');
const image = name => readFileSync(join(imageDir, name), 'utf8');
const inventoryBytes = readFileSync(join(repo, 'config/edge/functions.json'));
const products = ['console', 'console-v2', 'portal', 'landing', 'migrate'];
const temporary = [];

function directory() {
  const path = mkdtempSync(join(tmpdir(), 'dev-container-images-'));
  temporary.push(path);
  return path;
}

function token(key, claims, header = { alg: 'HS256', typ: 'JWT' }) {
  const encode = json => Buffer.from(JSON.stringify(json)).toString('base64url');
  const body = [encode(header), encode(claims)].join('.');
  return body + '.' + createHmac('sha256', key).update(body).digest('base64url');
}

afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

test('only protected main Nightly can publish and reruns must repeat the gate', () => {
  const workflow = parse(readFileSync(join(repo, '.github/workflows/dev-container-images.yml'), 'utf8'));
  expect(workflow.on).toEqual({ workflow_call: null, workflow_dispatch: null });
  expect(workflow.permissions).toEqual({});
  const { 'ci-gate': gate, publish } = workflow.jobs;
  expect(gate.if).toContain("github.repository == 'MasarX/masarx-platform'");
  expect(gate.if).toContain("github.ref == 'refs/heads/main' && github.ref_protected");
  expect(gate.permissions).toEqual({ actions: 'read', checks: 'read', contents: 'read' });
  expect(gate.steps[1].run).toContain('require-ci-gate.sh "$GITHUB_REPOSITORY" "$GITHUB_SHA" gh');
  expect(publish).toMatchObject({
    name: 'publish / Image digest manifest',
    needs: 'ci-gate',
    environment: 'dev-container-images',
    permissions: { contents: 'read', packages: 'write', 'id-token': 'write', attestations: 'write' },
  });
  expect(publish.if).toBe(
    "${{ github.workflow_ref == format('{0}/.github/workflows/nightly.yml@refs/heads/main', github.repository) && needs.ci-gate.outputs.attempt == github.run_attempt }}",
  );
  const build = publish.steps.find(step => step.run === 'bash config/ops/images/dev-runtime/publish.sh');
  expect(build.env.MASARX_ENABLE_GHCR_BUILDCACHE).toBe("${{ vars.MASARX_ENABLE_GHCR_BUILDCACHE || 'false' }}");
  for (const name of ['DEV_RUNTIME_BROWSER_PROFILE', 'DEV_RUNTIME_TURNSTILE_SITE_KEY']) {
    expect(build.env[name]).toBe('${{ secrets.' + name + ' }}');
    expect(image('publish.sh')).toContain('process.env.' + name);
  }
  const actions = [gate, publish].flatMap(job => job.steps).filter(step => step.uses);
  for (const { uses } of actions) expect(uses).toMatch(/@[0-9a-f]{40}$/);
  expect(actions.filter(step => step.uses.startsWith('actions/attest-build-provenance@')).map(step => step.with))
    .toEqual([
      { 'subject-checksums': '${{ runner.temp }}/dev-container-images/image-checksums.txt', 'create-storage-record': false },
      { 'subject-path': '${{ runner.temp }}/dev-container-images/images-manifest.json', 'create-storage-record': false },
    ]);
  expect(actions.at(-1)).toMatchObject({
    id: 'manifest',
    'continue-on-error': true,
    with: {
      name: 'images-manifest', path: '${{ runner.temp }}/dev-container-images/images-manifest.json',
      'retention-days': 3, overwrite: true, 'if-no-files-found': 'error',
    },
  });
  expect(publish.steps.at(-1)).toMatchObject({ if: "${{ steps.manifest.outcome != 'success' }}" });
  expect(publish.steps.at(-1).run).toContain('exit 1');
  expect(image('publish.sh')).toContain('docker buildx imagetools inspect "$image@$digest" --raw');
  expect(image('publish.sh')).toContain('verify_edge_images "$here/edge-images.json"');
  expect(image('publish.sh')).toContain('docker buildx imagetools inspect "$ref" --raw');
});

test('edge-images.json pins valid Docker Hub digest references and excludes sample digests', () => {
  const edge = JSON.parse(image('edge-images.json'));
  const sampleDigests = new Set([
    'sha256:3a14efc837f78196f1caf06e9a19d37ca92ec96de864ad420c784a4850fb37f5',
    'sha256:586d12555ba2a2c1b732965f8342fa6309f01874a4ba07ce07474bdf1b5e296f',
  ]);
  expect(Object.keys(edge).sort()).toEqual(['caddy', 'tailscale']);
  expect(edge.caddy).toMatch(/^docker\.io\/library\/caddy@sha256:[0-9a-f]{64}$/);
  expect(edge.tailscale).toMatch(/^docker\.io\/tailscale\/tailscale@sha256:[0-9a-f]{64}$/);
  for (const [name, reference] of Object.entries(edge)) {
    const digest = reference.split('@')[1];
    expect(sampleDigests.has(digest)).toBe(false);
    expect(reference).toMatch(/^docker\.io\/[a-z0-9][a-z0-9./_-]*@sha256:[0-9a-f]{64}$/);
    expect(name.length).toBeGreaterThan(0);
  }
});

const edgeCaddyDigest = 'sha256:' + '1'.repeat(64);
const edgeCaddyChildDigest = 'sha256:' + '2'.repeat(64);
const edgeCaddyConfigDigest = 'sha256:' + '3'.repeat(64);
const edgeTailscaleDigest = 'sha256:' + '4'.repeat(64);
const edgeTailscaleConfigDigest = 'sha256:' + '5'.repeat(64);

test.each([
  ['multi-arch index and single-arch linux/amd64 manifests', {
    caddy: `docker.io/library/caddy@${edgeCaddyDigest}`,
    tailscale: `docker.io/tailscale/tailscale@${edgeTailscaleDigest}`,
  }, {
    [`docker.io/library/caddy@${edgeCaddyDigest}`]: {
      raw: {
        mediaType: 'application/vnd.oci.image.index.v1+json',
        manifests: [
          {
            digest: 'sha256:' + 'a'.repeat(64),
            platform: { os: 'unknown', architecture: 'unknown' },
            annotations: { 'vnd.docker.reference.type': 'attestation-manifest' },
          },
          { digest: 'sha256:' + 'b'.repeat(64), platform: { os: 'linux', architecture: 'arm64' } },
          { digest: edgeCaddyChildDigest, platform: { os: 'linux', architecture: 'amd64' } },
        ],
      },
    },
    [`docker.io/library/caddy@${edgeCaddyChildDigest}`]: {
      raw: { mediaType: 'application/vnd.oci.image.manifest.v1+json', config: { digest: edgeCaddyConfigDigest } },
      image: { os: 'linux', architecture: 'amd64' },
    },
    [`docker.io/tailscale/tailscale@${edgeTailscaleDigest}`]: {
      raw: { mediaType: 'application/vnd.oci.image.manifest.v1+json', config: { digest: edgeTailscaleConfigDigest } },
      image: { os: 'linux', architecture: 'amd64' },
    },
  }, 0, ''],
  ['multi-arch index missing linux/amd64 platform', {
    caddy: `docker.io/library/caddy@${edgeCaddyDigest}`,
  }, {
    [`docker.io/library/caddy@${edgeCaddyDigest}`]: {
      raw: {
        mediaType: 'application/vnd.oci.image.index.v1+json',
        manifests: [
          { digest: 'sha256:' + 'b'.repeat(64), platform: { os: 'linux', architecture: 'arm64' } },
        ],
      },
    },
  }, 1, 'does not expose a linux/amd64 manifest'],
  ['single-arch manifest for non-amd64 architecture', {
    tailscale: `docker.io/tailscale/tailscale@${edgeTailscaleDigest}`,
  }, {
    [`docker.io/tailscale/tailscale@${edgeTailscaleDigest}`]: {
      raw: { mediaType: 'application/vnd.oci.image.manifest.v1+json', config: { digest: edgeTailscaleConfigDigest } },
      image: { os: 'linux', architecture: 'arm64' },
    },
  }, 1, 'is not a linux/amd64 image'],
  ['missing registry digest (404 / inspect failure)', {
    caddy: `docker.io/library/caddy@${edgeCaddyDigest}`,
  }, {}, 1, 'could not be inspected'],
  ['missing linux/amd64 child manifest in multi-arch index', {
    caddy: `docker.io/library/caddy@${edgeCaddyDigest}`,
  }, {
    [`docker.io/library/caddy@${edgeCaddyDigest}`]: {
      raw: {
        mediaType: 'application/vnd.oci.image.index.v1+json',
        manifests: [
          { digest: edgeCaddyChildDigest, platform: { os: 'linux', architecture: 'amd64' } },
        ],
      },
    },
  }, 1, 'linux/amd64 manifest'],
  ['unpinned edge image reference', {
    caddy: 'docker.io/library/caddy:2-alpine',
  }, {}, 1, 'Invalid pinned edge image reference'],
])('publish.sh edge image verification handles %s', (_case, edgePins, responses, status, expectedError) => {
  const bash = process.platform === 'win32' ? join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';
  const workDir = directory();
  const edgeFile = join(workDir, 'edge-images.json');
  const mockFile = join(workDir, 'mock-registry.json');
  const logFile = join(workDir, 'inspect-calls.log');
  writeFileSync(edgeFile, JSON.stringify(edgePins, null, 2) + '\n');
  writeFileSync(mockFile, JSON.stringify(responses));
  const result = spawnSync(bash, ['--noprofile', '--norc', '-s'], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 5000,
    env: {
      ...process.env,
      BASH_ENV: '',
      TEST_EDGE_FILE: edgeFile,
      TEST_MOCK_FILE: mockFile,
      TEST_LOG_FILE: logFile,
    },
    input: String.raw`
set -euo pipefail
docker() {
  if [[ "$1" == buildx && "$2" == imagetools && "$3" == inspect ]]; then
    local ref="$4"
    local mode=""
    if [[ $# -ge 5 ]]; then mode="$5"; fi
    printf '%s %s\n' "$ref" "$mode" >> "$TEST_LOG_FILE"
    if [[ "$mode" == --raw ]]; then
      jq -er --arg ref "$ref" '.[$ref].raw // empty' "$TEST_MOCK_FILE"
      return $?
    fi
    if [[ "$mode" == --format ]]; then
      jq -er --arg ref "$ref" '.[$ref].image // empty' "$TEST_MOCK_FILE"
      return $?
    fi
  fi
  return 2
}
source config/ops/images/dev-runtime/publish.sh
verify_edge_images "$TEST_EDGE_FILE"
`,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(status);
  if (expectedError) {
    expect(result.stderr).toContain(expectedError);
  } else {
    const calls = readFileSync(logFile, 'utf8').trim().split('\n');
    expect(calls).toContain(`docker.io/library/caddy@${edgeCaddyDigest} --raw`);
    expect(calls).toContain(`docker.io/library/caddy@${edgeCaddyChildDigest} --raw`);
    expect(calls).toContain(`docker.io/library/caddy@${edgeCaddyChildDigest} --format`);
    expect(calls).toContain(`docker.io/tailscale/tailscale@${edgeTailscaleDigest} --raw`);
    expect(calls).toContain(`docker.io/tailscale/tailscale@${edgeTailscaleDigest} --format`);
  }
});

test.each(readdirSync(imageDir).filter(name => name.endsWith('.sh')))('%s does not invoke ripgrep', script => {
  expect(image(script)).not.toMatch(/(?:^|[\s/;&|('"`])rg(?=$|[\s;&|)'"`])/);
});

const noStore = 'Cache-Control: no-store\r\n';
const json = 'Content-Type: application/json; charset=utf-8\r\n';

test.each([
  ['valid CRLF headers', noStore + json, 0],
  ['CRLF without a content type parameter', noStore + 'Content-Type: application/json\r\n', 0],
  ['missing Cache-Control', json, 1],
  ['wrong Cache-Control', 'Cache-Control: no-store-extra\r\n' + json, 1],
  ['missing Content-Type', noStore, 1],
  ['wrong Content-Type', noStore + 'Content-Type: application/jsonp\r\n', 1],
  ['Docker cleanup failure', noStore + json, 19, 19],
  ['health and Docker cleanup failures', '', 1, 19],
  ['Docker start and cleanup failures', noStore + json, 17, 19, 17],
])('frontend smoke check exits and cleans up as expected for %s', (_case, headers, status, removeStatus = 0, startStatus = 0) => {
  const bash = process.platform === 'win32' ? join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';
  const origin = 'https://console.example.test';
  const smokeDir = join(directory(), 'smoke');
  const result = spawnSync(bash, ['--noprofile', '--norc', '-s', '--', 'frontend', commit, origin], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, BASH_ENV: '', SMOKE_HEADERS: headers, SMOKE_ORIGIN: origin,
      SMOKE_DIR: smokeDir, SMOKE_REMOVE_STATUS: String(removeStatus), SMOKE_START_STATUS: String(startStatus) },
    input: String.raw`
mktemp() { mkdir -- "$SMOKE_DIR" && printf '%s' "$SMOKE_DIR"; }
docker() {
  case "$1" in
    create|run) printf 'container' ;;
    start) return "$SMOKE_START_STATUS" ;;
    port) printf '127.0.0.1:8080' ;;
    exec) ;;
    rm) printf 'docker %s\n' "$*" >&2; return "$SMOKE_REMOVE_STATUS" ;;
    *) return 2 ;;
  esac
}
curl() {
  case "$*" in
    */__masarx_health)
      while [[ "$1" != -D ]]; do shift; done
      printf '%s' "$SMOKE_HEADERS" > "$2"
      printf '200'
      ;;
    *'%{redirect_url}'*) printf '307 %s/' "$SMOKE_ORIGIN" ;;
    */assets/missing.js) printf '404' ;;
  esac
}
jq() { return 0; }
rg() { return 127; }
source config/ops/images/dev-runtime/smoke-frontends.sh
`,
  });
  expect(result.error).toBeUndefined();
  expect(existsSync(smokeDir)).toBe(false);
  expect(result.status).toBe(status);
  const removals = result.stderr.split('\n').filter(line => line.startsWith('docker rm '));
  expect(removals).toEqual(Array(status === 0 ? 4 : 1).fill('docker rm -f -v container'));
});

test.each([
  ['network-conflict', []],
  ['volume-create', ['network rm owned-network']],
  ['db-create', ['volume rm owned-volume', 'network rm owned-network']],
  ['db-start', ['rm -f -v owned-db', 'volume rm owned-volume', 'network rm owned-network']],
  ['foreign-volume', ['rm -f -v owned-db', 'network rm owned-network']],
])('migration smoke cleanup after %s only removes resources it created', (failure, removals) => {
  const bash = process.platform === 'win32' ? join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';
  const log = join(directory(), 'docker.log');
  const result = spawnSync(bash, ['--noprofile', '--norc', '-s', '--', 'migration', commit], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, BASH_ENV: '', SMOKE_DOCKER_LOG: log, SMOKE_FAILURE: failure },
    input: String.raw`
docker() {
  printf '%s\n' "$*" >> "$SMOKE_DOCKER_LOG"
  case "$1 $2" in
    'run --rm') printf '2.0.0' ;;
    'network create')
      if [[ "$SMOKE_FAILURE" == network-conflict ]]; then printf 'foreign-network'; return 17; fi
      printf 'owned-network' ;;
    'volume create')
      if [[ "$SMOKE_FAILURE" == volume-create ]]; then printf 'foreign-volume'; return 17; fi
      printf 'owned-volume' ;;
    'create --network')
      if [[ "$SMOKE_FAILURE" == db-create ]]; then printf 'foreign-db'; return 17; fi
      printf 'owned-db' ;;
    'start owned-db'|'run --detach') return 17 ;;
    'volume inspect')
      if [[ "$SMOKE_FAILURE" == foreign-volume ]]; then printf 'foreign-owner'; else printf '%s' "$MASARX_SLOT_ID"; fi ;;
  esac
}
node() { printf 'synthetic'; }
openssl() { printf 'synthetic\n'; }
source config/ops/images/dev-runtime/smoke-migrate.sh
`,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(17);
  const calls = readFileSync(log, 'utf8').trim().split('\n');
  expect(calls.filter(line => /^(rm |volume rm |network rm )/.test(line))).toEqual(removals);
  if (failure !== 'network-conflict') {
    expect(calls).toContain('volume create --label io.masarx.smoke.migration=synthetic');
  }
});

test('manifest contains exactly the release identity, seven digest references and independent input seals', async () => {
  const { makeManifest } = await import('../../../config/ops/images/dev-runtime/manifest.mjs');
  const now = Math.floor(Date.now() / 1000);
  const key = token(randomBytes(32), { role: 'anon', exp: now + 7200 });
  const hosts = { console: 'console.example.test', 'console-v2': 'next.example.test',
    kong: 'gateway.example.test', landing: 'landing.example.test', portal: 'portal.example.test' };
  const profile = JSON.stringify({ hosts: Object.fromEntries(Object.entries(hosts).reverse()), anon_key: key });
  const env = { GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: 'MasarX/masarx-platform',
    GITHUB_REF_PROTECTED: 'true', GITHUB_WORKFLOW_REF: nightlyRef,
    GITHUB_EVENT_NAME: 'schedule', GITHUB_SHA: commit, GITHUB_RUN_ID: '21', GITHUB_RUN_ATTEMPT: '2' };
  const digest = sha256('synthetic image');
  const digests = Object.fromEntries(products.map(name => [name, digest]));
  const args = { env, digests, profile, edgeInventory: inventoryBytes };
  const manifest = makeManifest(args);
  const edge = JSON.parse(image('edge-images.json'));
  expect(manifest).toEqual({
    schema_version: 1, kind: 'dev-runtime', repository: env.GITHUB_REPOSITORY, ref: env.GITHUB_REF,
    platform: 'linux/amd64', commit, run_id: 21, run_attempt: 2,
    public_config_sha256: sha256(JSON.stringify({ anon_key: key, hosts }, null, 2) + '\n'),
    edge_inventory_sha256: sha256(inventoryBytes),
    images: {
      ...Object.fromEntries(products.map(name => [name, {
        digest, reference: `ghcr.io/masarx/masarx-platform-${name}@${digest}`,
      }])),
      ...Object.fromEntries(Object.entries(edge).map(([name, reference]) => [name, {
        digest: reference.split('@')[1], reference,
      }])),
    },
  });
  expect(Object.keys(edge).sort()).toEqual(['caddy', 'tailscale']);
  const manual = { ...env, GITHUB_EVENT_NAME: 'workflow_dispatch' };
  expect(makeManifest({ ...args, env: manual })).toEqual(manifest);
  for (const overrides of [
    { GITHUB_EVENT_NAME: 'push' }, { GITHUB_REF_PROTECTED: 'false' },
    { GITHUB_WORKFLOW_REF: nightlyRef.replace('nightly.yml', 'dev-container-images.yml') },
    { GITHUB_REF: 'refs/heads/MAIN' }, { GITHUB_REPOSITORY: 'fork/masarx-platform' },
  ]) expect(() => makeManifest({ ...args, env: { ...manual, ...overrides } })).toThrow(/identity/);
  expect(() => makeManifest({ ...args, env: { ...env, GITHUB_RUN_ATTEMPT: '01' } })).toThrow(/identity/);
  expect(() => makeManifest({ ...args, digests: { ...digests, portal: 'latest' } })).toThrow(/digest/);
  expect(() => makeManifest({ ...args, profile: JSON.stringify({ hosts, anon_key: token(randomBytes(32), {
    role: 'service_role', exp: now + 7200,
  }) }) })).toThrow(/anon key/);
});

test.each(products)('%s uses pinned stage bases and a locked, fileless npm build', service => {
  const dockerfile = image(service + '.Dockerfile');
  const bases = dockerfile.match(/^FROM .+$/gm);
  expect(bases.length).toBeGreaterThan(1);
  for (const base of bases) expect(base).toMatch(/^FROM [\w./:-]+@sha256:[0-9a-f]{64}(?: AS [a-z-]+)?$/);
  const version = readFileSync(join(repo, '.nvmrc'), 'utf8').trim();
  expect(bases.some(base => base.includes(`/node:${version}-`))).toBe(true);
  expect(dockerfile).toContain('npm ci --ignore-scripts');
  expect(dockerfile).not.toMatch(/^COPY\s+\.\s|^COPY .*\b(?:\.env|secrets|credentials)\b/m);
  // Multi-stage cache ordering: only manifests/lockfiles enter before npm ci; app source copies come after.
  const [beforeInstall, afterInstall] = dockerfile.split(/RUN .*npm ci --ignore-scripts[^\n]*\n/);
  expect(afterInstall).toBeDefined();
  expect(beforeInstall).toContain('COPY .nvmrc package.json package-lock.json ./');
  const lockfile = JSON.parse(readFileSync(join(repo, 'package-lock.json'), 'utf8'));
  const workspaceManifestDirs = Object.values(lockfile.packages || {})
    .filter(entry => entry && entry.link === true && typeof entry.resolved === 'string')
    .map(entry => entry.resolved)
    .sort();
  expect(workspaceManifestDirs.length).toBeGreaterThan(0);
  for (const dir of workspaceManifestDirs) {
    expect(beforeInstall).toContain(`COPY ${dir}/package.json ${dir}/`);
  }
  expect(beforeInstall).not.toMatch(/^COPY (?:apps\/|packages\/|scripts\/|assets\/|supabase\/functions\/|docs\/|config\/)\s/m);
  expect(afterInstall).toMatch(/^COPY apps\/ apps\/$/m);
  expect(afterInstall).toMatch(/^COPY packages\/ packages\/$/m);
  const ignore = readFileSync(join(repo, '.dockerignore'), 'utf8');
  for (const line of ['.git', '**/.env*', '**/secrets', '**/test-results']) expect(ignore.split('\n')).toContain(line);
  if (service === 'migrate') {
    expect(beforeInstall).not.toContain('COPY --from=deno');
    expect(afterInstall).toMatch(/^COPY --from=deno \/deno \/usr\/local\/bin\/deno$/m);
    expect(dockerfile).toContain('CMD ["/usr/local/bin/masarx-migrate"]');
    expect(dockerfile).not.toContain('browser_profile');
  } else {
    expect(dockerfile).toMatch(/^USER node$/m);
    expect(dockerfile).toContain('id=browser_profile,required=true');
  }
});

test('all five dev-runtime Dockerfiles share an identical AS build prefix through npm ci for 5-way local deduplication', () => {
  const buildPrefixes = products.map(service => {
    const dockerfile = image(service + '.Dockerfile');
    const match = dockerfile.match(/(FROM docker\.io\/library\/node:[^\n]+ AS build\n[\s\S]*?RUN [^\n]*npm ci --ignore-scripts[^\n]*)/);
    expect(match).not.toBeNull();
    return match[1];
  });
  for (const prefix of buildPrefixes.slice(1)) {
    expect(prefix).toBe(buildPrefixes[0]);
  }
});

const consoleCacheFrom = ['--cache-from', 'type=registry,ref=ghcr.io/masarx/masarx-platform-console:buildcache'];
const consoleCacheTo = ['--cache-to', 'type=registry,ref=ghcr.io/masarx/masarx-platform-console:buildcache,mode=max'];

const unsetCache = {
  GITHUB_REPOSITORY: 'MasarX/masarx-platform',
  GITHUB_WORKFLOW_REF: nightlyRef,
  GITHUB_EVENT_NAME: 'schedule',
  GITHUB_REF: 'refs/heads/main',
  GITHUB_REF_PROTECTED: 'true',
};
const nightlyCache = { ...unsetCache, MASARX_ENABLE_GHCR_BUILDCACHE: 'true' };

test.each([
  ['unset cache flag', unsetCache, []],
  ['disabled cache', { ...nightlyCache, MASARX_ENABLE_GHCR_BUILDCACHE: 'false' }, []],
  ['non-boolean cache flag', { ...nightlyCache, MASARX_ENABLE_GHCR_BUILDCACHE: '1' }, []],
  ['scheduled main', nightlyCache, [...consoleCacheFrom, ...consoleCacheTo]],
  ['manual Nightly', { ...nightlyCache, GITHUB_EVENT_NAME: 'workflow_dispatch' }, [...consoleCacheFrom, ...consoleCacheTo]],
  ['direct dispatch', { ...nightlyCache, GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_WORKFLOW_REF: nightlyRef.replace('nightly.yml', 'dev-container-images.yml') }, consoleCacheFrom],
  ['push', { ...nightlyCache, GITHUB_EVENT_NAME: 'push' }, consoleCacheFrom],
  ['pull request', { ...nightlyCache, GITHUB_EVENT_NAME: 'pull_request' }, consoleCacheFrom],
  ['unprotected main', { ...nightlyCache, GITHUB_REF_PROTECTED: 'false' }, consoleCacheFrom],
  ['feature branch', { ...nightlyCache, GITHUB_REF: 'refs/heads/feat/test' }, consoleCacheFrom],
  ['fork', { ...nightlyCache, GITHUB_REPOSITORY: 'fork/masarx-platform' }, consoleCacheFrom],
])('publish.sh BuildKit registry cache args for %s', (_label, envOverrides, expectedArgs) => {
  const bash = process.platform === 'win32' ? join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';
  const env = { ...process.env, BASH_ENV: '', ...envOverrides };
  if (!Object.prototype.hasOwnProperty.call(envOverrides, 'MASARX_ENABLE_GHCR_BUILDCACHE')) {
    delete env.MASARX_ENABLE_GHCR_BUILDCACHE;
  }
  const result = spawnSync(bash, ['--noprofile', '--norc', '-e', '-u', '-o', 'pipefail', '-c',
    'source config/ops/images/dev-runtime/publish.sh; mapfile -t args < <(buildkit_cache_args ghcr.io/masarx/masarx-platform-console); if (( ${#args[@]} > 0 )); then printf "%s\\n" "${args[@]}"; fi'], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 5000,
    env,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  const lines = result.stdout.trim() === '' ? [] : result.stdout.trim().split('\n');
  expect(lines).toEqual(expectedArgs);
});

test('publish.sh pins the docker-container BuildKit builder image by immutable SHA-256 digest', () => {
  const script = readFileSync(join(repo, 'config/ops/images/dev-runtime/publish.sh'), 'utf8');
  expect(script).toMatch(
    /docker buildx create --name "\$builder" --driver docker-container[\s\\]+--driver-opt image=moby\/buildkit@sha256:[0-9a-f]{64}[\s\\]+--use/,
  );
  expect(script).not.toMatch(/moby\/buildkit:(?:buildx-stable-1|latest)/);
});

test.each(['console', 'portal'])('%s opts into standalone and the health headers per image build', async service => {
  const { PHASE_PRODUCTION_SERVER } = require('next/constants');
  const path = `../../../apps/${service}/next.config.js`;
  const config = require(path);
  const original = process.env.NEXT_OUTPUT_STANDALONE;
  try {
    delete process.env.NEXT_OUTPUT_STANDALONE;
    const hosted = await config(PHASE_PRODUCTION_SERVER, {});
    expect(hosted.output).toBeUndefined();
    expect((await hosted.headers()).find(row => row.source === '/__masarx_health')).toBeUndefined();
    process.env.NEXT_OUTPUT_STANDALONE = '1';
    jest.resetModules();
    const standalone = await require(path)(PHASE_PRODUCTION_SERVER, {});
    expect(standalone.output).toBe('standalone');
    expect((await standalone.headers()).find(row => row.source === '/__masarx_health')).toEqual({
      source: '/__masarx_health',
      headers: [
        { key: 'Cache-Control', value: 'no-store' },
        { key: 'Content-Type', value: 'application/json; charset=utf-8' },
      ],
    });
    expect(image('build-frontend.mjs')).toContain('writeFileSync(`apps/${service}/public/__masarx_health`, JSON.stringify(marker))');
  } finally {
    if (original === undefined) delete process.env.NEXT_OUTPUT_STANDALONE;
    else process.env.NEXT_OUTPUT_STANDALONE = original;
    jest.resetModules();
  }
});

test.each(['console-v2', 'landing'])('%s serves a release health response and the exact static routing rules', async service => {
  const { createStaticServer } = await import('../../../config/ops/images/dev-runtime/static-server.mjs');
  const root = directory();
  mkdirSync(join(root, 'ar/track'), { recursive: true });
  mkdirSync(join(root, 'ar/drivers/status'), { recursive: true });
  writeFileSync(join(root, 'index.html'), '<script nonce="MASARX_CSP_NONCE" src="/assets/index.js"></script>');
  writeFileSync(join(root, 'ar/track/index.html'), 'ar');
  writeFileSync(join(root, 'ar/drivers/status/index.html'), 'status');
  writeFileSync(join(root, '_headers'), '/*\n  X-Frame-Options: DENY\n  X-Content-Type-Options: nosniff\n');
  const server = createStaticServer({ root, commit, service, gateway: 'https://gateway.example.test' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const request = (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options);
  try {
    const marker = await request('/__masarx_health', { redirect: 'error' });
    expect(marker.status).toBe(200);
    expect(marker.headers.get('Cache-Control')).toBe('no-store');
    expect(await marker.json()).toEqual({ commit, service });
    expect((await request('/__masarx_health', { method: 'POST' })).status).toBe(405);
    expect((await request('/assets/missing.js', { headers: { Accept: 'text/html' } })).status).toBe(404);
    expect((await request('/missing.js', { headers: { Accept: 'text/html' } })).status).toBe(404);
    expect((await request('/broken/%ff')).status).toBe(400);
    if (service === 'landing') {
      const localized = await request('/ar/track/');
      expect(await localized.text()).toBe('ar');
      expect(localized.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(await (await request('/ar/drivers/status/synthetic')).text()).toBe('status');
      expect((await request('/_headers')).status).toBe(404);
      expect((await request('/ar/track?status=pending', { redirect: 'manual' })).headers.get('Location'))
        .toBe('/ar/track/?status=pending');
    } else {
      const open = () => request('/auth/callback', { headers: { Accept: 'text/html' } });
      const first = await open();
      const second = await open();
      const csp = first.headers.get('Content-Security-Policy');
      const nonce = /'nonce-([^']+)'/.exec(csp)[1];
      expect(first.status).toBe(200);
      expect(first.headers.get('X-Frame-Options')).toBe('DENY');
      expect(await first.text()).toContain(`nonce="${nonce}"`);
      expect(second.headers.get('Content-Security-Policy')).not.toContain(nonce);
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('Console enables the same legacy redirects in hosted and standalone builds', async () => {
  const originalEnv = process.env;
  const origin = 'https://next.example.test';
  process.env = { ...originalEnv, CONSOLE_V2_LEGACY_REDIRECTS: 'true', CONSOLE_V2_ORIGIN: origin };
  delete process.env.NEXT_OUTPUT_STANDALONE;
  try {
    const { PHASE_PRODUCTION_SERVER } = require('next/constants');
    const loadConfig = async () => {
      jest.resetModules();
      return require('../../../apps/console/next.config.js')(PHASE_PRODUCTION_SERVER, {});
    };
    const hostedRedirects = await (await loadConfig()).redirects();
    expect(hostedRedirects).toContainEqual({
      source: '/', destination: origin + '/', permanent: false, basePath: false,
    });

    process.env.NEXT_OUTPUT_STANDALONE = '1';
    const standaloneRedirects = await (await loadConfig()).redirects();
    expect(standaloneRedirects).toEqual(hostedRedirects);
    expect(standaloneRedirects.some(({ source }) => source === '/__masarx_health')).toBe(false);
  } finally {
    process.env = originalEnv;
    jest.resetModules();
  }
});

test('Edge authenticates the release and JWT routes and scopes worker environment', async () => {
  const { createDispatcher } = await import('../../../config/ops/images/dev-runtime/edge-dispatcher.mjs');
  global.crypto ??= webcrypto;
  const key = randomBytes(32).toString('hex');
  const now = 140000;
  const claims = { role: 'edge_api_caller_role', aud: 'authenticated', sub: 'edge-function',
    iss: 'supabase', exp: now + 300 };
  const env = { JWT_SECRET: key, MASARX_EDGE_FUNCTIONS_SHA256: sha256(inventoryBytes),
    MASARX_RELEASE_SHA: commit, EDGE_ENVIRONMENT: 'dev', EDGE_REQUIRE_DB_JWT: '1',
    EDGE_ALLOW_SERVICE_ROLE_FALLBACK: '0', API_CALLER_DB_JWT: 'scoped', SUPABASE_SERVICE_ROLE_KEY: 'internal',
    MARKETING_CORS_ALLOW_ORIGINS: 'https://landing.example.test' };
  const start = jest.fn(() => new Response(null, { status: 204 }));
  const options = { rawRegistry: inventoryBytes, release: { commit, inventory: sha256(inventoryBytes) },
    env, start, now: () => now };
  const dispatch = await createDispatcher(options);
  const request = (path, bearer, method = 'GET') => new Request('https://gateway.example.test' + path, {
    method, headers: bearer ? { Authorization: 'Bearer ' + bearer } : {},
  });
  const release = '/functions/v1/release-info';
  expect((await dispatch(request(release))).status).toBe(401);
  expect((await dispatch(request(release, token(key, { ...claims, exp: now })))).status).toBe(401);
  expect((await dispatch(request(release, token(randomBytes(32), claims)))).status).toBe(401);
  expect((await dispatch(request(release, token(key, { ...claims, sub: 'browser' })))).status).toBe(403);
  expect((await dispatch(request(release, token(key, claims), 'POST'))).status).toBe(405);
  const response = await dispatch(request(release, token(key, claims)));
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.json()).toEqual({ commit, api_caller_egress_mode: 'dev_direct' });
  expect((await dispatch(request('/api-caller', undefined, 'POST'))).status).toBe(401);
  expect((await dispatch(request('/absent'))).status).toBe(404);
  expect((await dispatch(request('/outbound-probe-ack'))).status).toBe(204);
  expect((await dispatch(request('/api-caller', token(key, claims), 'POST'))).status).toBe(204);
  expect(Object.fromEntries(start.mock.lastCall[1])).toEqual({
    EDGE_ENVIRONMENT: 'dev', EDGE_REQUIRE_DB_JWT: '1', EDGE_ALLOW_SERVICE_ROLE_FALLBACK: '0', API_CALLER_DB_JWT: 'scoped',
  });
  expect((await dispatch(request('/driver-signup-intake', undefined, 'OPTIONS'))).status).toBe(204);
  expect(Object.fromEntries(start.mock.lastCall[1]).DRIVER_SIGNUP_CORS_ALLOW_ORIGINS).toBe(env.MARKETING_CORS_ALLOW_ORIGINS);
  await expect(createDispatcher({ ...options, rawRegistry: Buffer.from('{}') })).rejects.toThrow(/binding/);
  const guarded = await createDispatcher({ ...options, env: { ...env, API_CALLER_GUARDED_EGRESS_PROXY_URL: '' } });
  expect((await guarded(request('/release-info', token(key, claims)))).status).toBe(503);
});

async function captureWorkerEnvironments(settings) {
  const { createDispatcher } = await import('../../../config/ops/images/dev-runtime/edge-dispatcher.mjs');
  global.crypto ??= webcrypto;
  const inventory = sha256(inventoryBytes);
  const workers = {};
  const dispatch = await createDispatcher({
    rawRegistry: inventoryBytes,
    release: { commit, inventory },
    env: {
      ...settings,
      JWT_SECRET: randomBytes(32).toString('hex'),
      MASARX_RELEASE_SHA: commit,
      MASARX_EDGE_FUNCTIONS_SHA256: inventory,
      EDGE_ENVIRONMENT: 'dev',
      EDGE_REQUIRE_DB_JWT: '1',
      EDGE_ALLOW_SERVICE_ROLE_FALLBACK: '0',
    },
    start: (name, pairs) => {
      workers[name] = Object.fromEntries(pairs);
      return new Response(null, { status: 204 });
    },
  });
  const enabled = JSON.parse(inventoryBytes).functions
    .filter(row => row.enabled && (!row.environments || row.environments.includes('dev')));
  for (const { name } of enabled) {
    const request = new Request('https://gateway.example.test/functions/v1/' + name, { method: 'OPTIONS' });
    expect((await dispatch(request)).status).toBe(204);
  }
  return workers;
}

test('every enabled DEV Edge worker receives only its scoped runtime settings', async () => {
  const serviceRole = 'SUPABASE_SERVICE_ROLE_KEY';
  const driverCors = 'DRIVER_SIGNUP_CORS_ALLOW_ORIGINS';
  const gatewayCors = 'API_GATEWAY_CORS_ALLOW_ORIGINS';
  const callerJwt = 'API_CALLER_DB_JWT';
  const rendererSigning = ['LABEL_RENDERER_SIGNING_KEY', 'LABEL_RENDERER_GATEWAY_JWT'];
  const ingressSettings = prefix => [
    prefix + '_CORS_ALLOW_ORIGINS', prefix + '_IP_HASH_SALT', prefix + '_TURNSTILE_SECRET_KEY',
  ];
  // Gateway, webhook and marketing use scoped DB JWTs in DEV.
  const scopedKeys = {
    'api-caller': [callerJwt, 'EDGE_INTERNAL_CALLER_ROLES', ...rendererSigning,
      'API_CALLER_GUARDED_EGRESS_PROXY_URL', 'API_CALLER_GUARDED_EGRESS_PROXY_USERNAME',
      'API_CALLER_GUARDED_EGRESS_PROXY_PASSWORD'],
    'api-gateway': ['API_GATEWAY_DB_JWT', gatewayCors],
    'contactless-pod-intake': [serviceRole, 'CONTACTLESS_POD_DB_JWT', 'CONTACTLESS_POD_SIGNING_ORIGIN'],
    'driver-application-documents': [serviceRole, driverCors],
    'driver-application-status': [serviceRole, driverCors],
    'driver-signup-intake': [serviceRole, ...ingressSettings('DRIVER_SIGNUP')],
    'fieldops-android-integrity-submit': [serviceRole],
    'fieldops-android-integrity-verify': [serviceRole, 'FIELDOPS_PLAY_INTEGRITY_CREDENTIALS'],
    'fieldops-reassignment-request': [serviceRole],
    'integration-plugin-studio': [serviceRole],
    'label-designer-assets': [serviceRole],
    'label-renderer': [serviceRole, 'LABEL_RENDERER_CORS_ALLOW_ORIGINS', 'LABEL_RENDERER_DB_JWT', ...rendererSigning],
    'marketing-lead-intake': ['MARKETING_DB_JWT', ...ingressSettings('MARKETING')],
    'marketplace-participant-review': [serviceRole],
    'metrics-echo-test': ['METRICS_ECHO_TEST_ENABLED'],
    'organization-profile': [serviceRole, gatewayCors],
    'outbound-probe-ack': [],
    'outbound-wake': [callerJwt],
    'public-shipment-tracking': [serviceRole, ...ingressSettings('PUBLIC_TRACKING')],
    'resource-import-studio': [serviceRole],
    'tenant-signup-console-request': [serviceRole],
    'tenant-signup-intake': [serviceRole, ...ingressSettings('TENANT_SIGNUP')],
    'tenant-signup-review': [serviceRole],
    'tenant-user-invite': [serviceRole],
    'ui-resource-download': [serviceRole],
    'webhook-receiver': ['WEBHOOK_DB_JWT', 'CONSOLE_WEBHOOK_TESTER_ORIGIN'],
  };
  const common = {
    SUPABASE_URL: 'https://gateway.example.test',
    EDGE_SUPABASE_URL: 'https://gateway-internal.example.test',
    EDGE_PUBLIC_SUPABASE_URL: 'https://gateway.example.test',
    SUPABASE_ANON_KEY: 'sample-anon',
    EDGE_ENVIRONMENT: 'dev',
    EDGE_REQUIRE_DB_JWT: '1',
    EDGE_ALLOW_SERVICE_ROLE_FALLBACK: '0',
  };
  const values = keys => Object.fromEntries(keys.map(key => [key, 'sample-' + key]));
  const workers = await captureWorkerEnvironments({
    ...common, ...values(Object.values(scopedKeys).flat()),
    EDGE_SUPABASE_SERVICE_ROLE_KEY: 'sample-service-alias',
    EDGE_SMOKE_ALLOW: 'sample-smoke-only',
  });
  expect(workers).toEqual(Object.fromEntries(Object.entries(scopedKeys)
    .map(([name, keys]) => [name, { ...common, ...values(keys) }])));
});

test.each(['absent', 'blank', 'explicit'])('Edge resolves %s public ingress settings against shared marketing values', async mode => {
  const ingress = [
    ['driver-signup-intake', 'DRIVER_SIGNUP'],
    ['public-shipment-tracking', 'PUBLIC_TRACKING'],
    ['tenant-signup-intake', 'TENANT_SIGNUP'],
  ];
  const shared = {
    CORS_ALLOW_ORIGINS: 'https://landing.example.test',
    IP_HASH_SALT: 'sample-shared-salt',
    TURNSTILE_SECRET_KEY: 'sample-shared-secret',
  };
  const settings = Object.fromEntries(Object.entries(shared).map(([suffix, value]) => ['MARKETING_' + suffix, value]));
  if (mode !== 'absent') {
    for (const [, prefix] of ingress) {
      for (const suffix of Object.keys(shared)) {
        const name = prefix + '_' + suffix;
        settings[name] = mode === 'blank' ? '  ' : 'sample-' + name;
      }
    }
  }
  const workers = await captureWorkerEnvironments(settings);
  for (const [name, prefix] of ingress) {
    for (const [suffix, value] of Object.entries(shared)) {
      const key = prefix + '_' + suffix;
      expect(workers[name][key]).toBe(mode === 'explicit' ? settings[key] : value);
      expect(workers[name]).not.toHaveProperty('MARKETING_' + suffix);
    }
  }
});

test('migration refuses incorrect targets, partial runs and rollback without a known, approved prefix', async () => {
  const { target, migrationPlan, buckets } = await import('../../../config/ops/images/dev-runtime/migrate.mjs');
  const env = { PGHOST: 'db', PGPORT: '5432', PGDATABASE: 'postgres', PGUSER: 'supabase_admin',
    PGPASSWORD: randomBytes(32).toString('hex'), MASARX_DEPLOY_TARGET: 'dev-runtime' };
  expect(target(env)).toMatchObject({ database: 'postgres', port: 5432 });
  for (const option of Object.keys(env)) expect(() => target({ ...env, [option]: 'refused' })).toThrow(/target/);
  const applied = { version: '20261201000000', file: 'first.sql', digest: sha256('first') };
  const queued = { version: '20261202000000', file: 'second.sql', digest: sha256('second') };
  const state = { current_commit: commit, in_progress: null };
  const current = { expected: [applied, queued], ledger: [applied], history: [applied.version], state };
  expect(migrationPlan({ ...current, ledger: [], history: [], state: {} })).toBe('bootstrap');
  expect(migrationPlan(current)).toBe('advance');
  expect(() => migrationPlan({ ...current, expected: [applied], priorRelease: true })).toThrow(/rollback/);
  expect(() => migrationPlan({ ...current, state: { ...state, in_progress: next } })).toThrow(/Partial/);
  expect(() => migrationPlan({ ...current, history: [queued.version] })).toThrow(/history/);
  expect(() => migrationPlan({ ...current, ledger: [queued], history: [queued.version] })).toThrow(/out-of-order/);
  const rollback = { ...current, expected: [applied], ledger: [applied, queued],
    history: [applied.version, queued.version] };
  expect(() => migrationPlan(rollback)).toThrow(/rollback/);
  expect(migrationPlan({
    ...rollback, rollback: { inventory: sha256(JSON.stringify([applied])), migration_count: 1 },
  })).toBe('rollback');
  const storage = readFileSync(join(repo, 'supabase/config.toml'), 'utf8');
  expect(buckets(storage).map(bucket => bucket.name)).toEqual(['labels', 'label-render-assets', 'fieldops-evidence']);
  expect(() => buckets(storage.replace('public = false', 'public = true'))).toThrow(/bucket policy/);
  expect(image('enroll.sql')).toMatch(/slot_id uuid PRIMARY KEY[\s\S]*system_identifier text NOT NULL/);
  expect(image('enroll.sql')).toContain('LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS');
  expect(image('migrate.mjs')).toContain('pg_try_advisory_lock');
});

test('Edge bundle promotion verifies the checksum and retains an existing release', async () => {
  const { installBundle } = await import('../../../config/ops/images/dev-runtime/migrate.mjs');
  const root = directory();
  const source = directory();
  const raw = JSON.stringify({ functions: [{ name: 'api-caller', enabled: true }] });
  const digest = sha256(raw);
  const writeBundle = sourceCommit => {
    mkdirSync(join(source, 'main'), { recursive: true });
    mkdirSync(join(source, 'functions/api-caller'), { recursive: true });
    const files = {
      'functions.json': raw, 'main/release.json': JSON.stringify({ commit: sourceCommit, inventory: digest }),
      'main/index.ts': 'entrypoint', 'main/edge-dispatcher.mjs': 'dispatcher', 'functions/api-caller/index.ts': 'worker',
    };
    for (const [path, body] of Object.entries(files)) writeFileSync(join(source, path), body);
    writeFileSync(join(source, 'SHA256SUMS'), Object.entries(files).map(([path, body]) =>
      `${sha256(body).slice(7)}  ${path}`).join('\n') + '\n');
  };
  writeBundle(commit);
  installBundle(root, source, commit, digest);
  installBundle(root, source, commit, digest);
  writeBundle(next);
  writeFileSync(join(source, 'main/index.ts'), 'tampered');
  expect(() => installBundle(root, source, next, digest)).toThrow(/checksum/);
  writeBundle(next);
  installBundle(root, source, next, digest);
  expect(readFileSync(join(root, commit, 'main/index.ts'), 'utf8')).toBe('entrypoint');
  expect(readFileSync(join(root, next, 'main/index.ts'), 'utf8')).toBe('entrypoint');
});

test('the historical migration replay prefix matches the reviewed file bytes', async () => {
  const { inventory } = await import('../../../config/ops/images/dev-runtime/migrate.mjs');
  const baseline = JSON.parse(image('migration-baseline.json'));
  const prefix = inventory(join(repo, 'supabase/migrations')).filter(row => row.version <= baseline.revision);
  expect(prefix.at(-1).version).toBe(baseline.revision);
  expect(sha256(JSON.stringify(prefix))).toBe(baseline.inventory_sha256);
});

test('real pending migrations from the baseline pass screening and route receipt-guarded advances to preflight', async () => {
  const { inspectPendingMigrations } = require('../../../scripts/deploy/check-pending-migrations.cjs');
  const { pendingScreenOutcome } = await import('../../../config/ops/images/dev-runtime/migrate.mjs');
  const baseline = JSON.parse(image('migration-baseline.json'));
  const approvals = JSON.parse(readFileSync(join(repo, 'config/deploy/destructive-migrations.json'), 'utf8'));
  const result = inspectPendingMigrations(join(repo, 'supabase/migrations'), baseline.revision, approvals);
  expect(result.risks).toEqual([]);
  expect(pendingScreenOutcome({ plan: 'bootstrap', previous: baseline.revision, ...result })).toBe('allow');
  expect(pendingScreenOutcome({ plan: 'advance', previous: baseline.revision, ...result }))
    .toBe(result.receiptGuardPending ? 'verify-receipt' : 'allow');
  expect(() => pendingScreenOutcome({
    plan: 'bootstrap', previous: baseline.revision, risks: ['unapproved'], receiptGuardPending: false,
  })).toThrow(/Pending migration screen refused/);
  expect(() => pendingScreenOutcome({
    plan: 'advance', previous: baseline.revision, risks: ['unapproved'], receiptGuardPending: true,
  })).toThrow(/Pending migration screen refused/);
  expect(pendingScreenOutcome({
    plan: 'bootstrap', previous: baseline.revision, risks: [], receiptGuardPending: true,
  })).toBe('allow');
  expect(pendingScreenOutcome({
    plan: 'advance', previous: '20261114121000', risks: [], receiptGuardPending: true,
  })).toBe('verify-receipt');
  expect(pendingScreenOutcome({
    plan: 'advance', previous: '20261114120959', risks: [], receiptGuardPending: true,
  })).toBe('allow');
  expect(pendingScreenOutcome({
    plan: 'advance', previous: baseline.revision, risks: [], receiptGuardPending: false,
  })).toBe('allow');
  expect(image('migrate.Dockerfile')).toContain(
    'COPY scripts/deploy/dev-executor-plan-diagnostic.sql ./dev-executor-plan-diagnostic.sql',
  );
  expect(image('migrate.mjs')).toContain('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;');
  expect(image('migrate.mjs')).toContain('dev-executor-plan-diagnostic.sql');
});

test('migration children report a bounded, redacted output tail on failure', async () => {
  const { run } = await import('../../../config/ops/images/dev-runtime/migrate.mjs');
  const env = { PGPASSWORD: randomBytes(32).toString('hex'), GOTRUE_JWT_SECRET: 'Synthetic' + randomBytes(12).toString('base64url') };
  const script = `for (let i = 0; i < 200; i++) console.error('applying ' + i);
    console.error('connect postgresql://supabase_admin:' + process.env.PGPASSWORD + '@db:5432/postgres failed');
    console.error('startup ' + process.env.GOTRUE_JWT_SECRET);
    console.error('ERROR: deadlock detected (SQLSTATE 40P01)');
    process.exitCode = 1;`;
  const failure = await run(process.execPath, ['-e', script], { env }).catch(error => error);
  expect(failure.message).toBe(`${process.execPath} failed (1)`);
  expect(failure.outputTail).toContain('ERROR: deadlock detected (SQLSTATE 40P01)');
  expect(failure.outputTail).toContain('applying 199');
  expect(failure.outputTail).not.toContain('applying 150');
  expect(failure.outputTail.split('\n').length).toBeLessThanOrEqual(40);
  const stdout = await run(process.execPath, ['-e', "console.log('ready ' + process.env.PGPASSWORD); process.exitCode = 3"], { env })
    .catch(error => error);
  expect(stdout.outputTail).toMatch(/^ready \[REDACTED/);
  for (const value of Object.values(env)) {
    expect(failure.outputTail).not.toContain(value);
    expect(stdout.outputTail).not.toContain(value);
  }
  expect(await run(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { env: {} }, undefined, 't\n'))
    .toBe('t\n');
  expect((await run(process.execPath, ['-e', 'process.exit(2)'], { env: {} }).catch(error => error)).outputTail)
    .toBeUndefined();
});

// Models the launch control (effective setting and postgresql.auto.conf entry), the marker table and pg_cron backends.
function cronDb({ setting = 'on', auto = null, file = auto, table = false, running = [] } = {}) {
  const state = { setting, auto: file, table, marker: null, running: [...running], statements: [], down: false, fail: null };
  const ok = { rows: [] };
  const db = { state, query: async (sql, params = []) => {
    state.statements.push(sql);
    if (state.down) throw new Error('Connection terminated unexpectedly');
    if (state.fail?.(sql)) throw Object.assign(new Error('could not write postgresql.auto.conf'), { code: '58030' });
    if (sql === "ALTER SYSTEM SET cron.launch_active_jobs = 'off'") { state.auto = 'off'; return ok; }
    if (sql === "ALTER SYSTEM SET cron.launch_active_jobs = 'on'") { state.auto = 'on'; return ok; }
    if (sql === 'ALTER SYSTEM RESET cron.launch_active_jobs') { state.auto = null; return ok; }
    if (sql.includes('pg_reload_conf')) { state.setting = state.auto ?? 'on'; return { rows: [{ reloaded: true }] }; }
    if (sql.includes('pg_file_settings')) return { rows: [{ setting: state.setting, context: 'sighup', auto: state.auto }] };
    if (sql.includes('pg_settings')) return { rows: [{ setting: state.setting, context: 'sighup' }] };
    if (sql.includes('pg_stat_activity')) return { rows: [{ running: state.running.shift() ?? 0 }] };
    if (sql.includes('to_regclass')) return { rows: [{ exists: state.table }] };
    if (sql.startsWith('CREATE TABLE masarx_dev_slot.cron_pause')) { state.table = true; return ok; }
    if (sql.startsWith('INSERT INTO masarx_dev_slot.cron_pause')) {
      if (state.marker) throw new Error('duplicate key value violates unique constraint');
      state.marker = { paused_by: params[0], prior_auto_setting: params[1] };
      return ok;
    }
    if (sql.startsWith('SELECT prior_auto_setting')) return { rows: state.marker ? [state.marker] : [] };
    if (sql === 'DELETE FROM masarx_dev_slot.cron_pause') { state.marker = null; return ok; }
    throw new Error('Unexpected SQL: ' + sql);
  } };
  return db;
}
const alterSystem = db => db.state.statements.filter(sql => sql.startsWith('ALTER SYSTEM'));
const noWait = async () => {};

test('migration apply records the cron pause, then restores exactly the prior setting', async () => {
  const { withCronPaused } = await import('../../../config/ops/images/dev-runtime/migrate.mjs');
  for (const auto of [null, 'on']) {
    const db = cronDb({ auto, running: [2, 1] });
    expect(await withCronPaused(db, commit, async () => {
      // The marker is durable before ALTER SYSTEM, and running jobs have finished before apply starts.
      const insert = db.state.statements.findIndex(sql => sql.startsWith('INSERT INTO masarx_dev_slot.cron_pause'));
      expect(insert).toBeLessThan(db.state.statements.indexOf("ALTER SYSTEM SET cron.launch_active_jobs = 'off'"));
      expect(db.state.marker).toEqual({ paused_by: commit, prior_auto_setting: auto });
      expect(db.state.setting).toBe('off');
      expect(db.state.running).toEqual([]);
      return 'applied';
    }, noWait)).toBe('applied');
    expect(db.state).toMatchObject({ setting: 'on', auto, marker: null, table: true });
    expect(alterSystem(db).at(-1)).toBe(auto === null
      ? 'ALTER SYSTEM RESET cron.launch_active_jobs' : "ALTER SYSTEM SET cron.launch_active_jobs = 'on'");
  }
  const failed = cronDb({ table: true });
  const error = Object.assign(new Error('supabase failed (1)'), { outputTail: 'ERROR: deadlock detected' });
  await expect(withCronPaused(failed, commit, async () => { throw error; }, noWait)).rejects.toBe(error);
  expect(error.message).toBe('supabase failed (1)');
  expect(error.cronResumeRefused).toBeUndefined();
  expect(failed.state).toMatchObject({ setting: 'on', auto: null, marker: null });
  expect(failed.state.statements.filter(sql => sql.startsWith('CREATE TABLE'))).toEqual([]);
});

test('a killed or disconnected migrate leaves a marker that the next run restores first', async () => {
  const { withCronPaused, recoverCronPause } = await import('../../../config/ops/images/dev-runtime/migrate.mjs');
  const killed = cronDb();
  let started;
  const applying = new Promise(resolve => { started = resolve; });
  // The process dies mid-apply: nothing after this point of the first run ever executes.
  withCronPaused(killed, commit, () => { started(); return new Promise(() => {}); }, noWait);
  await applying;
  expect(killed.state).toMatchObject({ setting: 'off', auto: 'off', marker: { paused_by: commit, prior_auto_setting: null } });
  const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await recoverCronPause(killed, noWait)).toBe(true);
    expect(killed.state).toMatchObject({ setting: 'on', auto: null, marker: null });
    expect(errors).toHaveBeenCalledWith('Restored pg_cron launches left paused by an interrupted migrate');
    expect(await recoverCronPause(killed, noWait)).toBe(false);
    expect(await recoverCronPause(cronDb(), noWait)).toBe(false);

    const lost = cronDb({ auto: 'on' });
    await expect(withCronPaused(lost, commit, async () => {
      lost.state.down = true;
      throw new Error('supabase failed (1)');
    }, noWait)).rejects.toMatchObject({ message: 'supabase failed (1)', cronResumeRefused:
      'pg_cron launches stay paused until the next migrate restores them (resume refused: Connection terminated unexpectedly)' });
    expect(lost.state).toMatchObject({ setting: 'off', marker: { prior_auto_setting: 'on' } });
    lost.state.down = false;
    expect(await recoverCronPause(lost, noWait)).toBe(true);
    expect(lost.state).toMatchObject({ setting: 'on', auto: 'on', marker: null });
  } finally {
    errors.mockRestore();
  }
  expect(image('migrate.mjs')).toMatch(/requireThat\(locked, [^\n]+\n\s+await recoverCronPause\(db\);\n/);
});

test('a cron resume error fails the run loudly and keeps the marker', async () => {
  const { withCronPaused, recoverCronPause } = await import('../../../config/ops/images/dev-runtime/migrate.mjs');
  const resetFails = sql => sql === 'ALTER SYSTEM RESET cron.launch_active_jobs';
  const db = cronDb();
  db.state.fail = resetFails;
  await expect(withCronPaused(db, commit, async () => 'applied', noWait)).rejects.toThrow(
    'Migrations applied, but pg_cron launches stay paused until the next migrate restores them: database SQLSTATE 58030');
  expect(db.state).toMatchObject({ setting: 'off', marker: { paused_by: commit } });

  const both = cronDb();
  both.state.fail = resetFails;
  const error = Object.assign(new Error('supabase failed (1)'), { outputTail: 'ERROR: deadlock detected' });
  await expect(withCronPaused(both, commit, async () => { throw error; }, noWait)).rejects.toBe(error);
  expect(error.message).toBe('supabase failed (1)');
  expect(error.cronResumeRefused).toBe(
    'pg_cron launches stay paused until the next migrate restores them (resume refused: database SQLSTATE 58030)');
  expect(image('migrate.mjs')).toContain("if (error.cronResumeRefused) console.error('DEV migration refused:', error.cronResumeRefused);");
  expect(error.outputTail).toBe('ERROR: deadlock detected');

  await expect(recoverCronPause(db, noWait)).rejects.toThrow(
    'pg_cron launches stay paused by an interrupted migrate; restore refused: database SQLSTATE 58030');
  expect(db.state.marker).toEqual({ paused_by: commit, prior_auto_setting: null });
  db.state.fail = null;
  const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await recoverCronPause(db, noWait)).toBe(true);
  } finally {
    errors.mockRestore();
  }
  expect(db.state).toMatchObject({ setting: 'on', auto: null, marker: null });
});

test('a cron pause set outside migrate is left exactly as found', async () => {
  const { withCronPaused } = await import('../../../config/ops/images/dev-runtime/migrate.mjs');
  const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    for (const operator of [{ setting: 'off', auto: 'off' }, { setting: 'off', auto: null }]) {
      const db = cronDb({ ...operator, running: [1] });
      expect(await withCronPaused(db, commit, async () => {
        expect(db.state.running).toEqual([]);
        return 'applied';
      }, noWait)).toBe('applied');
      expect(db.state).toMatchObject({ ...operator, marker: null, table: false });
      expect(alterSystem(db)).toEqual([]);
      await expect(withCronPaused(db, commit, async () => { throw new Error('supabase failed (1)'); }, noWait))
        .rejects.toThrow('supabase failed (1)');
      expect(db.state).toMatchObject(operator);
      expect(alterSystem(db)).toEqual([]);
    }
    expect(errors).toHaveBeenCalledWith('pg_cron launches were already paused outside migrate; leaving them as found');
  } finally {
    errors.mockRestore();
  }
  // An ALTER SYSTEM pause written but not yet reloaded, or a value this runner cannot restore, is refused untouched.
  for (const unsafe of [{ setting: 'on', file: 'off' }, { setting: 'on', file: 'maybe' }]) {
    const db = cronDb(unsafe);
    let applied = false;
    await expect(withCronPaused(db, commit, async () => { applied = true; }, noWait))
      .rejects.toThrow(/unapplied or unsupported setting/);
    expect(applied).toBe(false);
    expect(alterSystem(db)).toEqual([]);
    expect(db.state.marker).toBeNull();
  }
  const missing = cronDb();
  const query = missing.query;
  missing.query = async sql => sql.includes('pg_settings') ? { rows: [] } : query(sql);
  let applied = false;
  await expect(withCronPaused(missing, commit, async () => { applied = true; }, noWait))
    .rejects.toThrow(/Missing reloadable pg_cron/);
  expect(applied).toBe(false);
  expect(alterSystem(missing)).toEqual([]);
});

test('pg_cron jobs still running after the pause stop the apply and resume launches', async () => {
  const { withCronPaused } = await import('../../../config/ops/images/dev-runtime/migrate.mjs');
  const db = cronDb({ running: Array(240).fill(1) });
  let applied = false;
  await expect(withCronPaused(db, commit, async () => { applied = true; }, noWait))
    .rejects.toThrow('pg_cron jobs were still running after the launch pause');
  expect(applied).toBe(false);
  expect(db.state).toMatchObject({ setting: 'on', auto: null, marker: null });
});

test('the shared cron control is the one hosted CI uses', () => {
  const cron = require('../../../scripts/ci-hosted/cron-pause.cjs');
  expect(cron.PAUSE_CRON_LAUNCHES).toBe("ALTER SYSTEM SET cron.launch_active_jobs = 'off'");
  expect(cron.RESET_CRON_LAUNCHES).toBe('ALTER SYSTEM RESET cron.launch_active_jobs');
  for (const file of ['backend.cjs', 'integration.cjs']) {
    const source = readFileSync(join(repo, 'scripts/ci-hosted', file), 'utf8');
    expect(source).toContain("require('./cron-pause.cjs')");
    expect(source).not.toMatch(/ALTER SYSTEM (?:SET|RESET) cron\./);
  }
});

test('child output tails drop network addresses', () => {
  const { redactAddresses } = require('../../../scripts/ci-hosted/diagnostics.cjs');
  const ipv4 = [10, 0, 0, 7].join('.');
  const ipv6 = ['fd00', '', '7'].join(':');
  expect(redactAddresses(`dial ${ipv4}:5432 and [${ipv6}]:5432 at 01:17:01.1Z, supabase 2.67.1, std::io`))
    .toBe('dial [REDACTED_ADDRESS] and [[REDACTED_ADDRESS]]:5432 at 01:17:01.1Z, supabase 2.67.1, std::io');
  // A sentence-final address is still an address; a five-part version is not.
  expect(redactAddresses(`retrying ${ipv4}. Version 1.2.3.4.5`)).toBe('retrying [REDACTED_ADDRESS]. Version 1.2.3.4.5');
});
