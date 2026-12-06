const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const pins = require('../../../config/ci/hosted-integration-images.json');
const { services } = require('../../fixtures/ci/supabase-services-2.116.0.json');
const { prepareImages } = require('../../../scripts/ci-hosted/images.cjs');
const { rewrite } = require('../../../scripts/ci-hosted/docker-images.cjs');
const { readHostedIntegrationPins, resolveEdgeRuntimeCacheImage } = require('../../../scripts/edge/runtime-image-contract.cjs');

const root = path.resolve(__dirname, '../../..');
const pinPath = path.join(root, 'config/ci/hosted-integration-images.json');
const edge = pins.find(({ role }) => role === 'edge-runtime');
const cliEnv = { SUPABASE_CLI_VERSION: '2.116.0' };

function withIntegrationPins(rows) {
  return {
    readFileSync(file, encoding) {
      return file === pinPath ? JSON.stringify(rows) : fs.readFileSync(file, encoding);
    },
  };
}

test.each(['2.109.1', '2.116.0'])('changing the hosted release alone updates the cache image for CLI %s', (cliVersion) => {
  const release = { ...edge, tag: 'v99.0.0', digest: 'sha256:' + 'a'.repeat(64) };
  const input = withIntegrationPins(pins.map((pin) => pin === edge ? release : pin));

  expect(resolveEdgeRuntimeCacheImage(root, { SUPABASE_CLI_VERSION: cliVersion }, input))
    .toBe(`public.ecr.aws/${edge.image}:${release.tag}@${release.digest}`);
  expect(readHostedIntegrationPins(root, input).find(({ role }) => role === edge.role)).toEqual({
    ...release,
    registry_endpoint: `https://${edge.mirror}/v2/${edge.image}/manifests/${release.tag}`,
  });
});

test.each([
  ['missing', pins.filter((pin) => pin !== edge)],
  ['duplicated', [...pins, edge]],
  ['malformed', pins.map((pin) => pin === edge ? { ...edge, digest: 'latest' } : pin)],
])('rejects a %s Edge Runtime release record', (_case, rows) => {
  expect(() => resolveEdgeRuntimeCacheImage(root, cliEnv, withIntegrationPins(rows)))
    .toThrow('Expected exactly one valid Edge Runtime release');
});

test('rejects an exact CLI version outside the deploy contract', () => {
  expect(() => resolveEdgeRuntimeCacheImage(root, { SUPABASE_CLI_VERSION: '99.0.0' }, fs))
    .toThrow('no exact image contract for Supabase CLI 99.0.0');
});

test('preview and hosted integration cache keys use the shared release digest', () => {
  const readKey = (script, ...args) =>
    execFileSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' }).trim();

  expect(readKey('scripts/edge/verify-label-renderer-preview.cjs', '--cache-key'))
    .toBe(`label-renderer-runtime-v1-linux-amd64-${edge.digest}`);
  expect(readKey('scripts/ci-hosted/backend.cjs', 'image-cache-key', edge.role))
    .toBe(`hosted-pgtap-image-v2-linux-amd64-${edge.role}-${edge.digest.replace(':', '-')}`);
});

test('hosted CI uses an Edge image with the SQLite cache fix even when the CLI requests its older tag', async () => {
  const pin = readHostedIntegrationPins().find(({ role }) => role === 'edge-runtime');
  const cliTag = services.find(({ name }) => name === pin.image).local;
  const cliImage = `public.ecr.aws/${pin.image}:${cliTag}`;
  const pinnedImage = `${pin.mirror}/${pin.image}@${pin.digest}`;
  const checked = jest.fn(async (_command, [operation, subcommand]) =>
    operation === 'image' && subcommand === 'inspect' ? pin.image_id : '');

  expect(pin.tag).toMatch(/^v\d+\.\d+\.\d+$/);
  expect(pin.tag.localeCompare('v1.77.1', 'en', { numeric: true })).toBeGreaterThanOrEqual(0);
  await prepareImages([pin], { checked, timed: (_label, action) => action(), summary: {}, quiet: true });

  expect(checked).toHaveBeenCalledWith('docker', ['pull', '--platform', 'linux/amd64', pinnedImage], undefined, expect.any(Number), expect.any(Object));
  expect(checked).toHaveBeenCalledWith('docker', ['tag', pin.image_id, cliImage], undefined, expect.any(Number));
  const inspect = rewrite('GET', `/images/${cliImage}/json`, Buffer.alloc(0), [pin]);
  expect(inspect.url).toBe(`/images/${encodeURIComponent(pin.image_id)}/json`);
  const request = rewrite('POST', '/containers/create', Buffer.from(JSON.stringify({ Image: cliImage })), [pin]);
  expect(JSON.parse(request.body).Image).toBe(pin.image_id);
});
