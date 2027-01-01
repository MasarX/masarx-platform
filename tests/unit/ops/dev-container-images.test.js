const { spawnSync } = require('node:child_process');
const { createHash, createHmac, randomBytes, randomUUID, webcrypto } = require('node:crypto');
const { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { once } = require('node:events');
const { parse } = require('yaml');

const repo = resolve(__dirname, '../../..');
const imageDir = join(repo, 'config/ops/images/dev-runtime');
const commit = 'a'.repeat(40);
const mainRef = 'MasarX/masarx-platform/.github/workflows/main.yml@refs/heads/main';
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

test('only the protected main train can publish and reruns must repeat the gate', () => {
  const workflow = parse(readFileSync(join(repo, '.github/workflows/main.yml'), 'utf8'));
  const { 'dev-image-gate': gate, 'build-container-image': buildImage, 'publish-dev-images': publish } = workflow.jobs;
  for (const text of ["needs.admit.outputs.lane == 'train'", "needs.main-gate.result == 'success'",
    "github.repository == 'MasarX/masarx-platform'", "github.ref == 'refs/heads/main' && github.ref_protected"]) {
    expect(gate.if).toContain(text);
  }
  expect(gate.permissions).toEqual({ actions: 'read', checks: 'read', contents: 'read' });
  expect(gate.steps[1].run).toContain('require-ci-gate.sh "$GITHUB_REPOSITORY" "$GITHUB_SHA" gh');
  expect(buildImage).toMatchObject({
    name: 'Build and archive immutable container images',
    needs: ['admit', 'main-gate', 'dev-image-gate'],
    environment: 'dev-container-images',
    permissions: { contents: 'read', packages: 'write' },
  });
  expect(buildImage.if).toContain("needs.main-gate.result == 'success'");
  expect(buildImage.if).toContain("needs.dev-image-gate.result == 'success'");
  const build = buildImage.steps.find(step => step.run?.includes('config/ops/images/dev-runtime/publish.sh'));
  expect(build.env.MASARX_ENABLE_GHCR_BUILDCACHE).toBe("${{ vars.MASARX_ENABLE_GHCR_BUILDCACHE || 'false' }}");
  for (const name of ['DEV_RUNTIME_BROWSER_PROFILE', 'DEV_RUNTIME_TURNSTILE_SITE_KEY']) {
    expect(build.env[name]).toBe('${{ secrets.' + name + ' }}');
    expect(image('publish.sh')).toContain('process.env.' + name);
  }
  expect(publish).toMatchObject({
    name: 'publish / Image digest manifest',
    needs: ['admit', 'dev-image-gate', 'build-bundle', 'verify-dev-bundle'],
    environment: 'dev-container-images',
    permissions: { contents: 'read', packages: 'write', 'id-token': 'write', attestations: 'write' },
  });
  expect(publish.if).toBe("${{ needs.admit.outputs.lane == 'train' && !cancelled() && needs.dev-image-gate.result == 'success' && "
    + "needs.build-bundle.result == 'success' && needs.verify-dev-bundle.result == 'success' && "
    + 'needs.dev-image-gate.outputs.attempt == github.run_attempt }}');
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

test.each([
  ['current contracts', [401, 403, 422], ''],
  ['gateway message', [401], 'without bearer'],
  ['gateway status', [401], 'without bearer'],
  ['anonymous status', [401, 403], 'expected HTTP 403, received HTTP 400'],
  ['anonymous code', [401, 403], 'HTTP 403 error envelope'],
  ['legacy anonymous', [401, 403], 'HTTP 403 error envelope'],
  ['signed status', [401, 403, 422], 'expected HTTP 422, received HTTP 400'],
  ['signed code', [401, 403, 422], 'HTTP 422 error envelope'],
  ['legacy signed', [401, 403, 422], 'HTTP 422 error envelope'],
  ['unexpected message', [401, 403, 422], 'HTTP 422 error envelope'],
  ['wrong request', [401, 403, 422], 'HTTP 422 error envelope'],
  ['missing correlation', [401, 403, 422], 'HTTP 422 error envelope'],
  ['wrong trace', [401, 403, 422], 'HTTP 422 error envelope'],
  ['wrong header', [401, 403, 422], 'HTTP 422 response headers'],
  ['wrong traceparent', [401, 403, 422], 'HTTP 422 response headers'],
])('migration image Edge smoke checks %s', (scenario, probes, failure) => {
  const cwd = directory();
  mkdirSync(join(cwd, 'edge-bundle'));
  writeFileSync(join(cwd, 'edge-bundle/functions.json'), inventoryBytes);
  const shared = pathToFileURL(join(repo, 'supabase/functions/_shared/mod.mjs')).href;
  // Run the exact stdin program sent to the image, using the real Edge error normalizer.
  const [, smoke] = image('smoke-migrate.sh').match(/<<'NODE'\r?\n([\s\S]+?)\r?\nNODE\b/);
  const result = spawnSync(process.execPath, ['-'], {
    cwd, encoding: 'utf8', timeout: 5000,
    env: { JWT_SECRET: randomBytes(32).toString('hex'), MASARX_RELEASE_SHA: commit, scenario },
    input: `
const scenario = process.env.scenario;
const requestIds = new Set();
globalThis.fetch = async (url, options) => {
  const request = new Request(url, options);
  const auth = request.headers.get('authorization');
  if (url.endsWith('/release-info')) {
    if (!auth) return Response.json({ error: 'Invalid JWT' }, { status: 401 });
    return Response.json({ commit: process.env.MASARX_RELEASE_SHA, api_caller_egress_mode: 'dev_direct' },
      { headers: { 'Cache-Control': 'no-store' } });
  }
  if (!url.endsWith('/api-caller')) return new Response();
  assert.equal(request.method, 'POST');
  assert.equal(await request.clone().text(), '{}');
  if (!auth) {
    console.log(401);
    return Response.json({ error: scenario === 'gateway message' ? 'private-detail' : 'Invalid JWT' },
      { status: scenario === 'gateway status' ? 403 : 401 });
  }
  const role = JSON.parse(Buffer.from(auth.split('.')[1], 'base64url')).role;
  const anonymous = role === 'anon';
  const status = anonymous ? 403 : 422;
  console.log(status);
  const id = request.headers.get('x-request-id');
  assert.ok(!requestIds.has(id));
  requestIds.add(id);
  const code = anonymous ? 'authorization_failed' : 'invalid_invocation';
  const { withEdgeResponseContext } = await import(${JSON.stringify(shared)});
  const response = await withEdgeResponseContext(() => Response.json({ error: { code } }, { status }))(request);
  let body = await response.json();
  const name = anonymous ? 'anonymous' : 'signed';
  if (scenario === name + ' code') body.error.code = 'other_error';
  if (scenario === 'legacy ' + name) body = { error: anonymous ? 'Unauthorized role' : 'Provide exactly one of job_id or batch' };
  if (!anonymous) {
    if (scenario === 'unexpected message') body.error.message = 'private-detail';
    if (scenario === 'wrong request') body.request_id = crypto.randomUUID();
    if (scenario === 'missing correlation') delete body.correlation_id;
    if (scenario === 'wrong trace') body.trace_id = crypto.randomUUID().replaceAll('-', '');
    if (scenario === 'wrong header') response.headers.set('x-request-id', crypto.randomUUID());
    if (scenario === 'wrong traceparent') response.headers.set('traceparent', 'private-detail');
  }
  return Response.json(body, { headers: response.headers, status: scenario === name + ' status' ? 400 : status });
};
${smoke}`,
  });
  expect(result.error).toBeUndefined();
  expect(result.stdout.trim().split(/\s+/).map(Number)).toEqual(probes);
  expect(result.status).toBe(failure ? 1 : 0);
  expect(result.stderr.trim()).toBe(failure ? 'Edge smoke failed at api-caller ' + failure : '');
});

test('manifest contains exactly the release identity, seven digest references and independent input seals', async () => {
  const { makeManifest } = await import('../../../config/ops/images/dev-runtime/manifest.mjs');
  const now = Math.floor(Date.now() / 1000);
  const key = token(randomBytes(32), { role: 'anon', exp: now + 7200 });
  const hosts = { console: 'console.example.test', 'console-v2': 'next.example.test',
    kong: 'gateway.example.test', landing: 'landing.example.test', portal: 'portal.example.test' };
  const profile = JSON.stringify({ hosts: Object.fromEntries(Object.entries(hosts).reverse()), anon_key: key });
  const env = { GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: 'MasarX/masarx-platform',
    GITHUB_REF_PROTECTED: 'true', GITHUB_WORKFLOW_REF: mainRef,
    GITHUB_EVENT_NAME: 'push', GITHUB_SHA: commit, GITHUB_RUN_ID: '21', GITHUB_RUN_ATTEMPT: '2' };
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
  const mainTrainPush = {
    ...env,
    GITHUB_WORKFLOW_REF: mainRef,
    GITHUB_EVENT_NAME: 'push',
  };
  expect(makeManifest({ ...args, env: mainTrainPush })).toEqual(manifest);
  const mainTrainDispatch = {
    ...mainTrainPush,
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_SHA: next,
    EXPECTED_SHA: commit,
  };
  expect(makeManifest({ ...args, env: mainTrainDispatch })).toEqual(manifest);
  for (const overrides of [
    { GITHUB_EVENT_NAME: 'schedule' }, { GITHUB_REF_PROTECTED: 'false' },
    { GITHUB_WORKFLOW_REF: mainRef.replace('main.yml', 'scheduled-security-health.yml') },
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
  GITHUB_WORKFLOW_REF: mainRef,
  GITHUB_EVENT_NAME: 'push',
  GITHUB_REF: 'refs/heads/main',
  GITHUB_REF_PROTECTED: 'true',
};
const mainCache = { ...unsetCache, MASARX_ENABLE_GHCR_BUILDCACHE: 'true' };

test.each([
  ['unset cache flag', unsetCache, []],
  ['disabled cache', { ...mainCache, MASARX_ENABLE_GHCR_BUILDCACHE: 'false' }, []],
  ['non-boolean cache flag', { ...mainCache, MASARX_ENABLE_GHCR_BUILDCACHE: '1' }, []],
  ['main push', mainCache, [...consoleCacheFrom, ...consoleCacheTo]],
  ['manual main deploy', { ...mainCache, GITHUB_EVENT_NAME: 'workflow_dispatch' }, [...consoleCacheFrom, ...consoleCacheTo]],
  ['another workflow', { ...mainCache, GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_WORKFLOW_REF: mainRef.replace('main.yml', 'scheduled-security-health.yml') }, consoleCacheFrom],
  ['schedule', { ...mainCache, GITHUB_EVENT_NAME: 'schedule' }, consoleCacheFrom],
  ['pull request', { ...mainCache, GITHUB_EVENT_NAME: 'pull_request' }, consoleCacheFrom],
  ['unprotected main', { ...mainCache, GITHUB_REF_PROTECTED: 'false' }, consoleCacheFrom],
  ['feature branch', { ...mainCache, GITHUB_REF: 'refs/heads/feat/test' }, consoleCacheFrom],
  ['fork', { ...mainCache, GITHUB_REPOSITORY: 'fork/masarx-platform' }, consoleCacheFrom],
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
  writeFileSync(join(root, '_headers'), [
    '/*',
    '  X-Frame-Options: DENY',
    '  X-Content-Type-Options: nosniff',
    '  Referrer-Policy: strict-origin-when-cross-origin',
    '  Cache-Control: public, max-age=0, must-revalidate, stale-while-revalidate=60',
    '',
    '/ar/track',
    '  ! Referrer-Policy',
    '  Referrer-Policy: no-referrer',
    '',
    '/ar/track/*',
    '  ! Referrer-Policy',
    '  Referrer-Policy: no-referrer',
    '',
    '/ar/drivers/status/*',
    '  ! Referrer-Policy',
    '  Referrer-Policy: no-referrer',
    '  ! Cache-Control',
    '  Cache-Control: no-store',
    '',
  ].join('\n'));
  const server = createStaticServer({ root, commit, service, gateway: 'https://gateway.example.test' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const request = (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options);
  try {
    const marker = await request('/__masarx_health', { redirect: 'error' });
    expect(marker.status).toBe(200);
    expect(marker.headers.get('Cache-Control')).toBe('no-store');
    expect(await marker.json()).toEqual({ commit, service });
    const methodNotAllowed = await request('/__masarx_health', { method: 'POST' });
    expect(methodNotAllowed.status).toBe(405);
    expect(methodNotAllowed.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(methodNotAllowed.headers.get('Cache-Control')).toBe('no-store');
    expect((await request('/assets/missing.js', { headers: { Accept: 'text/html' } })).status).toBe(404);
    expect((await request('/missing.js', { headers: { Accept: 'text/html' } })).status).toBe(404);
    expect((await request('/broken/%ff')).status).toBe(400);
    if (service === 'landing') {
      const localized = await request('/ar/track/');
      expect(await localized.text()).toBe('ar');
      expect(localized.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(localized.headers.get('Referrer-Policy')).toBe('no-referrer');
      const encodedTrack = await request('/ar/%74rack/');
      expect(await encodedTrack.text()).toBe('ar');
      expect(encodedTrack.headers.get('Referrer-Policy')).toBe('no-referrer');
      const driverStatus = await request('/ar/drivers/status/synthetic');
      expect(await driverStatus.text()).toBe('status');
      expect(driverStatus.headers.get('Referrer-Policy')).toBe('no-referrer');
      expect(driverStatus.headers.get('Cache-Control')).toBe('no-store');
      expect((await request('/_headers')).status).toBe(404);
      const trackRedirect = await request('/ar/track?status=pending', { redirect: 'manual' });
      expect(trackRedirect.headers.get('Location')).toBe('/ar/track/?status=pending');
      expect(trackRedirect.headers.get('Referrer-Policy')).toBe('no-referrer');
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

test('DEV telemetry uses registry names and existing writer privileges only', async () => {
  const settings = {
    OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.example.test',
    OTEL_SDK_DISABLED: 'false', OTEL_TRACES_SAMPLER_ARG: '0.25', OTEL_EXPORTER_OTLP_TIMEOUT: '900',
  };
  const workers = await captureWorkerEnvironments({
    ...settings, OTEL_EXPORTER_OTLP_HEADERS: 'private=value', EDGE_INVOCATION_METRICS_ENABLED: '1',
    SUPABASE_SERVICE_ROLE_KEY: 'sample-writer', EDGE_SERVICE_NAME: 'untrusted',
  });
  for (const [name, worker] of Object.entries(workers)) {
    expect(worker).toMatchObject({ ...settings, EDGE_SERVICE_NAME: name });
    expect(worker).not.toHaveProperty('OTEL_EXPORTER_OTLP_HEADERS');
    expect(worker.EDGE_INVOCATION_METRICS_ENABLED).toBe(worker.SUPABASE_SERVICE_ROLE_KEY ? '1' : undefined);
  }
  expect(workers['organization-profile'].EDGE_INVOCATION_METRICS_ENABLED).toBe('1');
  expect(workers['api-gateway']).not.toHaveProperty('EDGE_INVOCATION_METRICS_ENABLED');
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
  const localIngressCors = 'PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS';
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
    'api-gateway': ['API_GATEWAY_DB_JWT', gatewayCors, localIngressCors],
    'contactless-pod-intake': [serviceRole, 'CONTACTLESS_POD_DB_JWT', 'CONTACTLESS_POD_SIGNING_ORIGIN'],
    'driver-application-documents': [serviceRole, driverCors, 'DRIVER_SIGNUP_IP_HASH_SALT'],
    'driver-application-status': [serviceRole, driverCors, 'DRIVER_SIGNUP_IP_HASH_SALT'],
    'driver-signup-intake': [serviceRole, ...ingressSettings('DRIVER_SIGNUP')],
    'fieldops-android-integrity-submit': [serviceRole],
    'fieldops-android-integrity-verify': [serviceRole, 'FIELDOPS_PLAY_INTEGRITY_CREDENTIALS'],
    'fieldops-reassignment-request': [serviceRole, gatewayCors, localIngressCors],
    'integration-connection-oauth': [serviceRole, gatewayCors, localIngressCors, 'API_CALLER_GUARDED_EGRESS_PROXY_URL',
      'API_CALLER_GUARDED_EGRESS_PROXY_USERNAME', 'API_CALLER_GUARDED_EGRESS_PROXY_PASSWORD'],
    'integration-plugin-studio': [serviceRole, gatewayCors, localIngressCors],
    'label-designer-assets': [serviceRole, gatewayCors, localIngressCors],
    'label-renderer': [serviceRole, 'LABEL_RENDERER_CORS_ALLOW_ORIGINS', localIngressCors, 'LABEL_RENDERER_DB_JWT', ...rendererSigning],
    'marketing-lead-intake': ['MARKETING_DB_JWT', ...ingressSettings('MARKETING')],
    'marketplace-participant-review': [serviceRole],
    'metrics-echo-test': ['METRICS_ECHO_TEST_ENABLED'],
    'organization-profile': [serviceRole, gatewayCors, localIngressCors],
    'outbound-probe-ack': [],
    'outbound-wake': [callerJwt],
    'public-shipment-tracking': [serviceRole, ...ingressSettings('PUBLIC_TRACKING')],
    'resource-import-studio': [serviceRole, gatewayCors, localIngressCors],
    'support-case-files': [serviceRole, gatewayCors, localIngressCors],
    'tenant-signup-console-request': [gatewayCors, localIngressCors],
    'tenant-signup-intake': [serviceRole, ...ingressSettings('TENANT_SIGNUP')],
    'tenant-signup-review': [serviceRole, gatewayCors, localIngressCors],
    'tenant-user-invite': [serviceRole, gatewayCors, localIngressCors, 'CONSOLE_V2_ORIGIN', 'CONSOLE_V2_ALLOWED_ORIGINS', 'PORTAL_ORIGIN', 'PORTAL_ALLOWED_ORIGINS'],
    'ui-resource-download': [serviceRole, gatewayCors, localIngressCors, 'UI_RESOURCE_DOWNLOAD_ALLOWED_ORIGINS'],
    'user-password-reset': [serviceRole, gatewayCors, localIngressCors, 'CONSOLE_V2_ORIGIN', 'CONSOLE_V2_ALLOWED_ORIGINS', 'PORTAL_ORIGIN', 'PORTAL_ALLOWED_ORIGINS'],
    'webhook-receiver': ['WEBHOOK_DB_JWT', 'CONSOLE_WEBHOOK_TESTER_ORIGIN', localIngressCors],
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

test('DEV Edge dispatcher forwards PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS so loopback preflights succeed', async () => {
  const { createDispatcher } = await import('../../../config/ops/images/dev-runtime/edge-dispatcher.mjs');
  const { AUTHENTICATED_BROWSER_CORS_HEADERS, resolveCorsPolicy } = await import('../../../supabase/functions/_shared/cors.mjs');
  global.crypto ??= webcrypto;
  const inventory = sha256(inventoryBytes);
  const localOrigin = 'http://127.0.0.1:5175';
  const dispatch = await createDispatcher({
    rawRegistry: inventoryBytes,
    release: { commit, inventory },
    env: {
      JWT_SECRET: randomBytes(32).toString('hex'),
      MASARX_RELEASE_SHA: commit,
      MASARX_EDGE_FUNCTIONS_SHA256: inventory,
      EDGE_ENVIRONMENT: 'dev',
      EDGE_REQUIRE_DB_JWT: '1',
      EDGE_ALLOW_SERVICE_ROLE_FALLBACK: '0',
      API_GATEWAY_CORS_ALLOW_ORIGINS: 'https://console-v2.example.test',
      PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS: localOrigin,
    },
    start: (_name, pairs, req) => {
      const workerEnv = Object.fromEntries(pairs);
      const policy = resolveCorsPolicy(req, {
        hostedAllowedOrigins: workerEnv.API_GATEWAY_CORS_ALLOW_ORIGINS || '',
        localAllowedOrigins: workerEnv.PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS || '',
        allowedMethods: ['GET', 'POST', 'OPTIONS'],
        allowedHeaders: AUTHENTICATED_BROWSER_CORS_HEADERS,
      });
      if (policy.isCorsRequest && !policy.allowed) {
        return Response.json({ ok: false, error: { code: 'origin_not_allowed' } }, { status: 403, headers: policy.headers });
      }
      return new Response(null, { status: 204, headers: policy.headers });
    },
  });

  const affected = [
    'fieldops-reassignment-request', 'integration-connection-oauth', 'integration-plugin-studio',
    'label-designer-assets', 'organization-profile', 'resource-import-studio', 'support-case-files',
    'tenant-signup-console-request', 'tenant-signup-review', 'tenant-user-invite',
    'ui-resource-download', 'user-password-reset',
  ];
  for (const name of affected) {
    const allowed = await dispatch(new Request(`http://127.0.0.1:54321/functions/v1/${name}`, {
      method: 'OPTIONS',
      headers: { origin: localOrigin, 'access-control-request-method': 'POST' },
    }));
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get('access-control-allow-origin')).toBe(localOrigin);

    const unlisted = await dispatch(new Request(`http://127.0.0.1:54321/functions/v1/${name}`, {
      method: 'OPTIONS',
      headers: { origin: 'http://127.0.0.1:5299', 'access-control-request-method': 'POST' },
    }));
    expect(unlisted.status).toBe(403);
    expect(unlisted.headers.get('access-control-allow-origin')).toBeNull();

    const hostedSpoof = await dispatch(new Request(`https://gateway.example.test/functions/v1/${name}`, {
      method: 'OPTIONS',
      headers: { origin: localOrigin, 'access-control-request-method': 'POST' },
    }));
    expect(hostedSpoof.status).toBe(403);
    expect(hostedSpoof.headers.get('access-control-allow-origin')).toBeNull();
  }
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
      'functions/package.json': '{}\n',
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
  const sums = readFileSync(join(source, 'SHA256SUMS'), 'utf8');
  writeFileSync(join(source, 'SHA256SUMS'), sums.replace(/^.*functions\/package\.json\n/m, ''));
  expect(() => installBundle(root, source, next, digest)).toThrow(/Incomplete/);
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

test('receipt preflight uses the migration login and steps down only inside the read-only transaction', async () => {
  const { verifyExecutorReceipt } = await import('../../../config/ops/images/dev-runtime/migrate.mjs');
  const password = randomBytes(32).toString('hex');
  const signal = new AbortController().signal;
  const execute = jest.fn().mockResolvedValue('t\n');
  await verifyExecutorReceipt(password, signal, execute);
  expect(execute).toHaveBeenCalledTimes(1);
  const [command, args, { env }, childSignal, input] = execute.mock.calls[0];
  expect(command).toBe('psql');
  expect(args).toEqual(['--no-psqlrc', '--no-password', '--quiet', '--no-align', '--tuples-only', '--set=ON_ERROR_STOP=1']);
  expect(env).toEqual({ PATH: process.env.PATH, PGHOST: 'db', PGPORT: '5432', PGDATABASE: 'postgres',
    PGUSER: 'supabase_admin', PGPASSWORD: password, PGCONNECT_TIMEOUT: '8' });
  expect(childSignal).toBe(signal);
  expect(input.split('\n')).toEqual([
    'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;',
    'SET LOCAL ROLE postgres;',
    '\\i dev-executor-plan-diagnostic.sql',
    'ROLLBACK;',
    '\\echo :executor_plan_ok',
    '',
  ]);
});

test('receipt preflight refuses failed role switches and missing, negative or ambiguous verdicts', async () => {
  const { verifyExecutorReceipt } = await import('../../../config/ops/images/dev-runtime/migrate.mjs');
  const password = randomBytes(32).toString('hex');
  const denied = new Error('permission denied to set role');
  const execute = jest.fn().mockRejectedValueOnce(denied).mockResolvedValue('t\n');
  await expect(verifyExecutorReceipt(password, undefined, execute)).rejects.toBe(denied);
  expect(execute).toHaveBeenCalledTimes(1);
  for (const output of ['', 'f\n', 't\nf\n', ':executor_plan_ok\n']) {
    await expect(verifyExecutorReceipt(password, undefined, async () => output)).rejects.toThrow(/preflight refused/);
  }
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
const markerSql = image('cron-pause.sql');
const slotId = randomUUID();
const identity = { cluster: 'fixture-cluster' };
function cronDb({ setting = 'on', auto = null, file = auto, table = false, running = [] } = {}) {
  const state = { setting, auto: file, table, marker: null, running: [...running], statements: [], down: false, fail: null,
    guarded: table, locked: false, reloadApplies: true, onDrain: null, onOwnershipRead: null,
    slot: { slot_id: slotId, system_identifier: identity.cluster }, proofSafe: true };
  const ok = { rows: [] };
  let pendingTakeover;
  const db = { state, operatorPause: () => {
    const takeOver = () => {
      state.marker = null;
      state.auto = state.setting = 'off';
    };
    if (state.locked && state.guarded) pendingTakeover = takeOver;
    else takeOver();
  }, query: async (sql, params = []) => {
    state.statements.push(sql);
    if (state.down) throw new Error('Connection terminated unexpectedly');
    if (state.fail?.(sql)) throw Object.assign(new Error('could not write postgresql.auto.conf'), { code: '58030' });
    if (sql === markerSql) { state.table = state.guarded = true; return ok; }
    if (sql === "ALTER SYSTEM SET cron.launch_active_jobs = 'off'") { state.auto = 'off'; return ok; }
    if (sql === "ALTER SYSTEM SET cron.launch_active_jobs = 'on'") { state.auto = 'on'; return ok; }
    if (sql === 'ALTER SYSTEM RESET cron.launch_active_jobs') { state.auto = null; return ok; }
    if (sql.includes('pg_reload_conf')) {
      if (state.reloadApplies) state.setting = state.auto ?? 'on';
      return { rows: [{ reloaded: true }] };
    }
    if (sql.includes('pg_file_settings')) return { rows: [{ setting: state.setting, context: 'sighup', auto: state.auto }] };
    if (sql.includes('pg_settings')) return { rows: [{ setting: state.setting, context: 'sighup' }] };
    if (sql.includes('pg_stat_activity')) {
      state.onDrain?.();
      return { rows: [{ running: state.running.shift() ?? 0 }] };
    }
    if (sql === 'SELECT slot_id, system_identifier FROM masarx_dev_slot.identity') return { rows: [state.slot] };
    if (sql.includes('FROM pg_authid')) return { rows: [{ safe: state.proofSafe }] };
    if (sql.includes('FROM pg_trigger')) return { rows: [{ ready: state.guarded }] };
    if (sql.includes('to_regclass')) return { rows: [{ exists: state.table }] };
    if (sql.includes('pg_advisory_lock(')) { state.locked = true; return ok; }
    if (sql.includes('pg_advisory_unlock(')) {
      state.locked = false;
      pendingTakeover?.();
      pendingTakeover = undefined;
      return ok;
    }
    if (sql.startsWith('INSERT INTO masarx_dev_slot.cron_pause')) {
      if (!state.table) throw new Error('relation "masarx_dev_slot.cron_pause" does not exist');
      if (state.marker) throw new Error('duplicate key value violates unique constraint');
      const [pause_id, slot_id, paused_by, prior_auto_setting] = params;
      state.marker = { pause_id, slot_id, paused_by, prior_auto_setting, restoring: false };
      return ok;
    }
    if (sql.startsWith('SELECT pause_id, slot_id, prior_auto_setting, restoring FROM masarx_dev_slot.cron_pause')) {
      const current = state.marker && (params.length === 0 || state.marker.pause_id === params[0]) ? { ...state.marker } : null;
      state.onOwnershipRead?.();
      return { rows: current ? [current] : [] };
    }
    if (sql === 'UPDATE masarx_dev_slot.cron_pause SET restoring = true WHERE pause_id = $1') {
      if (state.marker?.pause_id === params[0]) state.marker.restoring = true;
      return ok;
    }
    if (sql === 'DELETE FROM masarx_dev_slot.cron_pause WHERE pause_id = $1') {
      if (state.marker?.pause_id === params[0]) state.marker = null;
      return ok;
    }
    throw new Error('Unexpected SQL: ' + sql);
  } };
  return db;
}
const alterSystem = db => db.state.statements.filter(sql => sql.startsWith('ALTER SYSTEM'));
const noWait = async () => {};
const paused = (db, work) => import('../../../config/ops/images/dev-runtime/migrate.mjs')
  .then(({ withCronPaused }) => withCronPaused(db, slotId, commit, work, noWait, markerSql));
const recover = db => import('../../../config/ops/images/dev-runtime/migrate.mjs')
  .then(({ recoverCronPause }) => recoverCronPause(db, identity, noWait, markerSql));
const quietly = async check => {
  const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    return await check(errors);
  } finally {
    errors.mockRestore();
  }
};

test('migration apply records the cron pause, then restores exactly the prior setting', async () => {
  for (const auto of [null, 'on']) {
    const db = cronDb({ auto, running: [2, 1] });
    expect(await paused(db, async () => {
      // The marker is durable before ALTER SYSTEM, and running jobs have finished before apply starts.
      const insert = db.state.statements.findIndex(sql => sql.startsWith('INSERT INTO masarx_dev_slot.cron_pause'));
      expect(db.state.statements.indexOf(markerSql)).toBeLessThan(insert);
      expect(insert).toBeLessThan(db.state.statements.indexOf("ALTER SYSTEM SET cron.launch_active_jobs = 'off'"));
      expect(db.state.marker).toMatchObject({ paused_by: commit, prior_auto_setting: auto, slot_id: slotId,
        pause_id: expect.any(String), restoring: false });
      expect(db.state.setting).toBe('off');
      expect(db.state.running).toEqual([]);
      return 'applied';
    })).toBe('applied');
    expect(db.state).toMatchObject({ setting: 'on', auto, marker: null, table: true });
    expect(alterSystem(db).at(-1)).toBe(auto === null
      ? 'ALTER SYSTEM RESET cron.launch_active_jobs' : "ALTER SYSTEM SET cron.launch_active_jobs = 'on'");
  }
  const failed = cronDb({ table: true });
  const error = Object.assign(new Error('supabase failed (1)'), { outputTail: 'ERROR: deadlock detected' });
  await expect(paused(failed, async () => { throw error; })).rejects.toBe(error);
  expect(error.message).toBe('supabase failed (1)');
  expect(error.cronResumeRefused).toBeUndefined();
  expect(failed.state).toMatchObject({ setting: 'on', auto: null, marker: null });
  // The additive DDL keeps an existing table and its rows during upgrade.
  expect(markerSql).toContain('CREATE TABLE IF NOT EXISTS masarx_dev_slot.cron_pause (');
  expect(markerSql).not.toMatch(/^\s*(?:DROP|TRUNCATE|DELETE|UPDATE|GRANT)\b/m);
  expect(failed.state.statements).not.toContain(markerSql);
  expect(image('migrate.mjs')).not.toContain('CREATE TABLE');
});

test('a killed or disconnected migrate leaves a marker that the next run restores first', async () => {
  const killed = cronDb();
  let started;
  const applying = new Promise(resolve => { started = resolve; });
  // The process dies mid-apply: nothing after this point of the first run ever executes.
  paused(killed, () => { started(); return new Promise(() => {}); });
  await applying;
  expect(killed.state).toMatchObject({ setting: 'off', auto: 'off', marker: { paused_by: commit, prior_auto_setting: null } });
  await quietly(async errors => {
    expect(await recover(killed)).toBe(slotId);
    expect(killed.state).toMatchObject({ setting: 'on', auto: null, marker: null });
    expect(errors).toHaveBeenCalledWith('Restored pg_cron launches left paused by an interrupted migrate');
    expect(await recover(killed)).toBe(slotId);
    expect(await recover(cronDb())).toBe(slotId);

    const lost = cronDb({ auto: 'on' });
    await expect(paused(lost, async () => {
      lost.state.down = true;
      throw new Error('supabase failed (1)');
    })).rejects.toMatchObject({ message: 'supabase failed (1)', cronResumeRefused:
      'pg_cron launches stay paused until the next migrate restores them (resume refused: Connection terminated unexpectedly)' });
    expect(lost.state).toMatchObject({ setting: 'off', marker: { prior_auto_setting: 'on' } });
    lost.state.down = false;
    expect(await recover(lost)).toBe(slotId);
    expect(lost.state).toMatchObject({ setting: 'on', auto: 'on', marker: null });
  });
  expect(image('migrate.mjs')).toMatch(/requireThat\(locked, [^\n]+\n[^]*const slotId = await recoverCronPause\(db, identity\);/);
});

test('a cron resume error fails the run loudly and keeps the marker', async () => {
  const resetFails = sql => sql === 'ALTER SYSTEM RESET cron.launch_active_jobs';
  const db = cronDb();
  db.state.fail = resetFails;
  await expect(paused(db, async () => 'applied')).rejects.toThrow(
    'DEV release recorded, but pg_cron launches stay paused until the next migrate restores them: database SQLSTATE 58030');
  expect(db.state).toMatchObject({ setting: 'off', marker: { paused_by: commit } });

  const both = cronDb();
  both.state.fail = resetFails;
  const error = Object.assign(new Error('supabase failed (1)'), { outputTail: 'ERROR: deadlock detected' });
  await expect(paused(both, async () => { throw error; })).rejects.toBe(error);
  expect(error.message).toBe('supabase failed (1)');
  expect(error.cronResumeRefused).toBe(
    'pg_cron launches stay paused until the next migrate restores them (resume refused: database SQLSTATE 58030)');
  expect(image('migrate.mjs')).toContain("if (error.cronResumeRefused) console.error('DEV migration refused:', error.cronResumeRefused);");
  expect(error.outputTail).toBe('ERROR: deadlock detected');

  await expect(recover(db)).rejects.toThrow(
    'pg_cron launches stay paused by an interrupted migrate; restore refused: database SQLSTATE 58030');
  expect(db.state.marker).toMatchObject({ paused_by: commit, prior_auto_setting: null, restoring: true });
  db.state.fail = null;
  expect(await quietly(() => recover(db))).toBe(slotId);
  expect(db.state).toMatchObject({ setting: 'on', auto: null, marker: null });
});

test('recovery reloads a restored cron setting and keeps the marker until launches are on', async () => {
  for (const auto of [null, 'on']) {
    const db = cronDb({ auto });
    await expect(paused(db, async () => {
      db.state.reloadApplies = false;
    })).rejects.toThrow('pg_cron did not acknowledge the launch resume');
    expect(db.state).toMatchObject({ setting: 'off', auto, marker: { restoring: true } });
    const writes = alterSystem(db);
    await expect(recover(db)).rejects.toThrow('pg_cron did not acknowledge the launch resume');
    expect(db.state).toMatchObject({ setting: 'off', auto, marker: { restoring: true } });

    db.state.reloadApplies = true;
    await quietly(() => recover(db));
    expect(db.state).toMatchObject({ setting: 'on', auto, marker: null });
    expect(alterSystem(db)).toEqual(writes);
  }
});

test('recovery refuses before writing on a wrong cluster, wrong slot, or unsafe proof role', async () => {
  const db = cronDb({ table: true, setting: 'off', auto: 'off' });
  db.state.marker = { pause_id: randomUUID(), slot_id: slotId, prior_auto_setting: null, restoring: false };
  const marker = db.state.marker;
  db.state.slot.system_identifier = 'copied-enrollment';
  await expect(recover(db)).rejects.toThrow('Enrolled slot identity refused');
  db.state.slot.system_identifier = identity.cluster;
  db.state.proofSafe = false;
  await expect(recover(db)).rejects.toThrow('Proof role has unexpected privileges');
  db.state.proofSafe = true;
  db.state.slot.slot_id = randomUUID();
  await expect(recover(db)).rejects.toThrow('pg_cron pause marker belongs to a different slot');
  expect(db.state).toMatchObject({ setting: 'off', auto: 'off', marker });
  expect(db.state.statements).not.toContain(markerSql);
  expect(db.state.statements).not.toContain('SELECT pg_reload_conf() AS reloaded');
  expect(alterSystem(db)).toEqual([]);
});

test('recovery can upgrade an older pause marker after verifying the enrolled slot', async () => {
  const db = cronDb({ table: true, setting: 'off', auto: null });
  db.state.guarded = false;
  db.state.marker = { pause_id: randomUUID(), slot_id: null, prior_auto_setting: null, restoring: false };
  await quietly(() => recover(db));
  expect(db.state).toMatchObject({ setting: 'on', auto: null, guarded: true, marker: null });
  expect(db.state.statements.indexOf(markerSql)).toBeLessThan(
    db.state.statements.indexOf('SELECT pg_reload_conf() AS reloaded'));
  expect(alterSystem(db)).toEqual([]);
});

// #2174 finding 1: the release was applied, then the resume failed; the release must stay recorded.
test('a resume that fails after a complete apply records the release and leaves only the pause to restore', async () => {
  const { applyRelease, migrationPlan } = await import('../../../config/ops/images/dev-runtime/migrate.mjs');
  const db = cronDb();
  db.state.fail = sql => sql === 'ALTER SYSTEM RESET cron.launch_active_jobs';
  const slot = { in_progress: null, current_commit: null, ledger: [] };
  const expected = [{ version: '20261201000000', file: '20261201000000_one.sql', digest: 'sha256:1' }];
  await expect(applyRelease({ db, slotId, commit, plan: 'bootstrap', signal: new AbortController().signal, wait: noWait, markerSql,
    apply: async () => { slot.in_progress = commit; },
    record: async () => {
      expect(db.state.setting).toBe('off');
      Object.assign(slot, { ledger: expected, current_commit: commit, in_progress: null });
    },
  })).rejects.toThrow('DEV release recorded, but pg_cron launches stay paused until the next migrate restores them');
  expect(slot).toEqual({ in_progress: null, current_commit: commit, ledger: expected });
  expect(db.state).toMatchObject({ setting: 'off', marker: { paused_by: commit } });

  // The next run restores launches, then finds a complete, consistent release rather than a partial one.
  db.state.fail = null;
  expect(await quietly(() => recover(db))).toBe(slotId);
  expect(db.state).toMatchObject({ setting: 'on', auto: null, marker: null });
  expect(migrationPlan({ expected, ledger: slot.ledger, history: expected.map(row => row.version),
    state: slot, priorRelease: false })).toBe('same');
});

// #2174 finding 2: a resume acts only on the run's own pause.
test('an operator pause made during a run survives that run and the next recovery', async () => {
  await quietly(async errors => {
    // The operator deletes the marker (with or without an ALTER SYSTEM pause of their own).
    for (const operatorAlter of [false, true]) {
      const db = cronDb();
      expect(await paused(db, async () => {
        if (operatorAlter) await db.query("ALTER SYSTEM SET cron.launch_active_jobs = 'off'");
        db.state.marker = null;
        return 'applied';
      })).toBe('applied');
      expect(db.state).toMatchObject({ setting: 'off', auto: 'off', marker: null });
      expect(alterSystem(db).filter(sql => sql !== "ALTER SYSTEM SET cron.launch_active_jobs = 'off'")).toEqual([]);
      const failed = cronDb();
      await expect(paused(failed, async () => {
        failed.state.marker = null;
        throw new Error('supabase failed (1)');
      })).rejects.toThrow('supabase failed (1)');
      expect(failed.state).toMatchObject({ setting: 'off', auto: 'off', marker: null });
    }
    expect(errors).toHaveBeenCalledWith('The pg_cron pause marker was removed during migrate; leaving launches as found');

    // The operator changes the launch control itself: the run leaves it as found and clears only its own row.
    for (const operator of ['ALTER SYSTEM RESET cron.launch_active_jobs', "ALTER SYSTEM SET cron.launch_active_jobs = 'on'"]) {
      const db = cronDb();
      let ran = 0;
      expect(await paused(db, async () => {
        await db.query(operator);
        ran = alterSystem(db).length;
        return 'applied';
      })).toBe('applied');
      expect(alterSystem(db)).toHaveLength(ran);
      expect(db.state.marker).toBeNull();
    }
    expect(errors).toHaveBeenCalledWith('pg_cron launch control changed after the migrate pause; leaving it as found');

    // A row left by a killed run whose pause an operator has since replaced is cleared without a restore.
    const killed = cronDb();
    let started;
    const applying = new Promise(resolve => { started = resolve; });
    paused(killed, () => { started(); return new Promise(() => {}); });
    await applying;
    await killed.query("ALTER SYSTEM SET cron.launch_active_jobs = 'on'");
    const before = alterSystem(killed).length;
    errors.mockClear();
    expect(await recover(killed)).toBe(slotId);
    expect(alterSystem(killed)).toHaveLength(before);
    expect(killed.state.marker).toBeNull();
    expect(errors).not.toHaveBeenCalledWith('Restored pg_cron launches left paused by an interrupted migrate');
  });
});

test('an operator taking over immediately after the ownership read keeps launches off', async () => {
  const db = cronDb();
  let takeoverAttempted = false;
  await paused(db, async () => {
    db.state.onOwnershipRead = () => {
      takeoverAttempted = true;
      db.operatorPause();
    };
  });
  expect(takeoverAttempted).toBe(true);
  expect(db.state).toMatchObject({ setting: 'off', auto: 'off', marker: null });
  expect(markerSql).toContain('BEFORE INSERT OR UPDATE OR DELETE ON masarx_dev_slot.cron_pause');
  expect(markerSql).toContain('pg_advisory_xact_lock(hashtextextended(TG_TABLE_SCHEMA');
});

test('a later pause marker for the same release does not give the old runner ownership', async () => {
  const db = cronDb();
  const replacement = randomUUID();
  await quietly(() => paused(db, async () => {
    db.state.marker.pause_id = replacement;
  }));
  expect(db.state).toMatchObject({ setting: 'off', marker: { pause_id: replacement, paused_by: commit } });
  expect(alterSystem(db)).toEqual(["ALTER SYSTEM SET cron.launch_active_jobs = 'off'"]);
});

// #2174 finding 3: a SIGTERM during the pause and job drain, before in_progress is written.
test('an interrupt before the in-progress marker writes nothing and resumes launches', async () => {
  const { applyRelease } = await import('../../../config/ops/images/dev-runtime/migrate.mjs');
  const guard = new AbortController();
  const db = cronDb({ running: [1] });
  db.state.onDrain = () => guard.abort();
  let applied = false;
  let recorded = false;
  await expect(applyRelease({ db, slotId, commit, plan: 'advance', signal: guard.signal, wait: noWait, markerSql,
    apply: async () => { applied = true; }, record: async () => { recorded = true; } }))
    .rejects.toMatchObject({ name: 'AbortError' });
  expect({ applied, recorded }).toEqual({ applied: false, recorded: false });
  expect(db.state).toMatchObject({ setting: 'on', auto: null, marker: null });
  expect(image('migrate.mjs')).toMatch(
    /const work = async \(\) => \{\n\s+signal\.throwIfAborted\(\);\n\s+await apply\(\);\n\s+await record\(\);/);
  expect(image('migrate.mjs')).toMatch(/const apply = async \(\) => \{\n(?:\s+\/\/[^\n]*\n)*\s+await db\.query\(`UPDATE \$\{cfg\}\.state SET in_progress/);
  expect(image('migrate.mjs')).toContain('await applyRelease({ db, slotId, commit, plan, signal, apply, record });');

  // A same-commit run does not pause launches, and still refuses an interrupt before in_progress.
  const same = cronDb();
  const stopped = new AbortController();
  stopped.abort();
  await expect(applyRelease({ db: same, slotId, commit, plan: 'same', signal: stopped.signal, wait: noWait, markerSql,
    apply: async () => { applied = true; }, record: async () => {} })).rejects.toMatchObject({ name: 'AbortError' });
  expect(applied).toBe(false);
  expect(same.state.statements).toEqual([]);
});

test('a cron pause set outside migrate is left exactly as found', async () => {
  await quietly(async errors => {
    for (const operator of [{ setting: 'off', auto: 'off' }, { setting: 'off', auto: null }]) {
      const db = cronDb({ ...operator, running: [1] });
      expect(await paused(db, async () => {
        expect(db.state.running).toEqual([]);
        return 'applied';
      })).toBe('applied');
      expect(db.state).toMatchObject({ ...operator, marker: null, table: false });
      expect(alterSystem(db)).toEqual([]);
      await expect(paused(db, async () => { throw new Error('supabase failed (1)'); }))
        .rejects.toThrow('supabase failed (1)');
      expect(db.state).toMatchObject(operator);
      expect(alterSystem(db)).toEqual([]);
    }
    expect(errors).toHaveBeenCalledWith('pg_cron launches were already paused outside migrate; leaving them as found');
  });
  // An ALTER SYSTEM pause written but not yet reloaded, or a value this runner cannot restore, is refused untouched.
  for (const unsafe of [{ setting: 'on', file: 'off' }, { setting: 'on', file: 'maybe' }]) {
    const db = cronDb(unsafe);
    let applied = false;
    await expect(paused(db, async () => { applied = true; }))
      .rejects.toThrow(/unapplied or unsupported setting/);
    expect(applied).toBe(false);
    expect(alterSystem(db)).toEqual([]);
    expect(db.state.marker).toBeNull();
  }
  const missing = cronDb();
  const query = missing.query;
  missing.query = async sql => sql.includes('pg_settings') ? { rows: [] } : query(sql);
  let applied = false;
  await expect(paused(missing, async () => { applied = true; }))
    .rejects.toThrow(/Missing reloadable pg_cron/);
  expect(applied).toBe(false);
  expect(alterSystem(missing)).toEqual([]);
});

test('pg_cron jobs still running after the pause stop the apply and resume launches', async () => {
  const db = cronDb({ running: Array(240).fill(1) });
  let applied = false;
  await expect(paused(db, async () => { applied = true; }))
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

// #2174 finding 4: settings waits share one bounded poll instead of each keeping its own loop.
test('hosted CI settings waits use the one shared poll', async () => {
  const { pollUntil } = require('../../../scripts/ci-hosted/cron-pause.cjs');
  const waits = [];
  const reads = [false, 0, 'ready'];
  expect(await pollUntil(async () => reads.shift(), 'never ready', async ms => waits.push(ms))).toBe('ready');
  expect(waits).toEqual([250, 250]);
  let checks = 0;
  waits.length = 0;
  await expect(pollUntil(async () => { checks++; return false; }, 'never ready', async ms => waits.push(ms)))
    .rejects.toThrow(new Error('never ready'));
  expect({ checks, waits: waits.length }).toEqual({ checks: 20, waits: 19 });
  for (const file of ['backend.cjs', 'integration.cjs', 'cron-pause.cjs']) {
    const source = readFileSync(join(repo, 'scripts/ci-hosted', file), 'utf8');
    expect(source.match(/for \(let attempt\b/g) ?? []).toHaveLength(file === 'cron-pause.cjs' ? 1 : 0);
    expect(source).not.toMatch(/\b(?:wait|delay)\(250\)/);
  }
});

// #2174 finding 5: the marker DDL ships in the image, and the pgTAP grant test applies the same file.
test('the cron pause marker DDL ships in the image and its grant test applies the same file', () => {
  expect(image('migrate.Dockerfile')).toMatch(/^COPY [^\n]*config\/ops\/images\/dev-runtime\/cron-pause\.sql \.\/$/m);
  const migrate = image('migrate.mjs');
  expect(migrate).toContain("readFileSync('cron-pause.sql', 'utf8')");
  expect(markerSql).toContain('REVOKE ALL ON TABLE masarx_dev_slot.cron_pause FROM PUBLIC, anon, authenticated;');
  const pgtap = readFileSync(join(repo, 'supabase/tests/pgtap/0zz_dev_slot_cron_pause_acl.sql'), 'utf8');
  expect(pgtap).toContain('\\ir ../../../config/ops/images/dev-runtime/cron-pause.sql');

  const smoke = image('smoke-migrate.sh');
  expect(migrate).toContain("readFileSync('enroll.sql', 'utf8')");
  expect(smoke).toContain('/usr/local/bin/masarx-migrate enroll');
  expect(smoke).toContain("has_schema_privilege(r, 'masarx_dev_slot', 'USAGE')");
  expect(smoke).toContain("has_table_privilege(r, 'masarx_dev_slot.cron_pause'");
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
