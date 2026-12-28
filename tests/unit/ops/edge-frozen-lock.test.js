const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { promisify } = require('node:util');
const yaml = require('yaml');

const root = path.resolve(__dirname, '../../..');
const script = 'scripts/edge/verify-frozen-lock.cjs';
const installer = 'scripts/edge/install-pinned-deno.sh';

test.each(['database', 'database-dry-run'])('%s checks the prepared Edge tree before using DEV credentials', jobName => {
  const workflow = yaml.parse(fs.readFileSync(path.join(root, '.github/workflows/main.yml'), 'utf8'));
  const job = workflow.jobs[jobName];
  if (jobName === 'database') {
    const materialize = job.steps.find(step => step.name === 'Materialize the verified immutable release surface');
    const deploy = job.steps.find(step => step.id === 'deploy');
    expect(materialize.run).toContain('surface=edge');
    expect(materialize.run).toContain('tar -xzf "release/$archive" -C "$EDGE_FROZEN_WORKDIR"');
    expect(deploy.run).toContain('verify-frozen-manifest.sh "$EDGE_FROZEN_WORKDIR"');
    expect(deploy.run).toContain('--workdir "$EDGE_FROZEN_WORKDIR"');
    expect(job.steps.indexOf(deploy)).toBeGreaterThan(job.steps.indexOf(materialize));
    return;
  }
  const stepName = 'Verify Edge frozen lock';
  const build = job.steps.find(step => step.name === stepName);
  const install = job.steps.find(step => step.name === 'Install pinned Deno');
  const before = job.steps.slice(0, job.steps.indexOf(build));
  const dev = job.steps.find(step => step.id === 'deploy' || step.id === 'measure');

  expect(workflow.permissions).toEqual({ contents: 'read' });
  expect(job.steps.indexOf(dev)).toBeGreaterThan(job.steps.indexOf(build));
  expect(dev.run).toContain(' link --project-ref ');
  expect(dev.run).toContain(' db push ');
  const prebuildSteps = JSON.stringify([workflow.env, job.env, ...before.filter(step => step.id !== 'guard')]);
  expect(prebuildSteps.replace(/\$\{\{ secrets\.[A-Z_]+ != '' \}\}/g, ''))
    .not.toMatch(/\bsecrets\./);
  if (jobName === 'database') {
    expect(build.run).toBe('node scripts/deploy/release-build.cjs materialize "$RUNNER_TEMP/release-artifact" "$EXPECTED_COMMIT" "$EXPECTED_SOURCE_DIGEST" edge');
    expect(build.env).toEqual({
      EXPECTED_COMMIT: '${{ inputs.expected_sha }}',
      EXPECTED_SOURCE_DIGEST: '${{ inputs.artifact_sha256 }}',
    });
    expect(build['continue-on-error']).toBeUndefined();
    expect(install).toBeUndefined();
    expect(JSON.stringify(before)).not.toMatch(/npm run edge:sync-shared|npm run edge:prepare-resource-import-exceljs|verify-frozen-lock\.cjs/);
    const probe = before.find(step => step.id === 'guard');
    expect(Object.entries(probe.env)).toEqual([
      ['CONFIGURED', expect.stringMatching(/^\$\{\{ (?:secrets\.[A-Z_]+ != '' && ){3}vars\.[A-Z_]+ != '' \}\}$/)],
    ]);
    const artifactVerify = before.find(step => step.name === 'Verify the release manifest and source digest');
    expect(artifactVerify).toBeDefined();
    expect(job.steps.indexOf(artifactVerify)).toBeLessThan(job.steps.indexOf(build));
    expect(dev.if).not.toContain('edge_lock');
    expect(dev.run).toContain(' functions deploy ');
  } else {
    expect(build.run).toBe(`node ${script}`);
    expect(build.env).toBeUndefined();
    expect(build['continue-on-error']).toBeUndefined();
    expect(before).toContain(install);
    expect(install.uses).toBe('./.github/actions/pinned-deno');
    expect(install.with).toBeUndefined();
    expect(install.if).toBe(build.if);
    const installScript = fs.readFileSync(path.join(root, installer), 'utf8');
    expect(installScript).toMatch(/\/v2\.9\.6\/deno-.*\.zip/);
    expect(installScript).toContain('sha256sum --check');
    const prepare = before.find(step => step.run?.includes('npm run edge:sync-shared'));
    expect(prepare.run).toContain('npm run edge:sync-shared\nnpm run edge:prepare-resource-import-exceljs');
    expect(build.if).toBeUndefined();
    expect(dev.if).toBeUndefined();
    expect(JSON.stringify(before)).not.toMatch(/\bsecrets\./);
  }
});

describe('Frozen Edge lock verifier', () => {
  const name = 'fixture-edge';
  const packageName = 'edge-frozen-fixture';
  const version = '1.0.0';
  const npmEntry = packageName + '@' + version;
  const exec = promisify(execFile);
  const temp = () => fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'edge-lock-test-'));
  const denoEnv = { ...process.env, DENO_NO_UPDATE_CHECK: '1' };
  let registryServer;
  let registryUrl;
  let fixturePackage;
  let stopVerifier;

  beforeAll(async () => {
    await exec('deno', ['--version'], { env: denoEnv });
    const fixture = temp();
    let tarball;
    try {
      const pkg = path.join(fixture, 'package');
      fs.mkdirSync(pkg);
      fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: packageName, version, main: 'index.js' }));
      fs.writeFileSync(path.join(pkg, 'index.js'), 'module.exports = "fixture";\n');
      const archive = path.join(fixture, 'fixture.tgz');
      await exec('tar', ['-czf', archive, '-C', fixture, 'package']);
      tarball = fs.readFileSync(archive);
    } finally {
      fs.rmSync(fixture, { recursive: true });
    }

    const esbuildArchive = process.env.EDGE_LOCK_ESBUILD_ARCHIVE;
    if (!esbuildArchive) throw new Error('Prepare the pinned esbuild archive before running the frozen Edge lock suite');
    const { stdout } = await exec('tar', ['-xOf', esbuildArchive, 'package/package.json']);
    const esbuild = JSON.parse(stdout);

    const routes = new Map();
    const servePackage = (name, version, tarball) => {
      // Frozen lock entries can load the canonical tarball path without fetching metadata.
      const archivePath = `/${name}/-/${path.posix.basename(name)}-${version}.tgz`;
      const integrity = 'sha512-' + createHash('sha512').update(tarball).digest('base64');
      const archive = { body: tarball, contentType: 'application/octet-stream', requests: 0 };
      routes.set(archivePath, archive);
      routes.set('/' + name, {
        contentType: 'application/json',
        requests: 0,
        body: JSON.stringify({
          name,
          'dist-tags': { latest: version },
          versions: {
            [version]: { name, version, dist: { integrity, tarball: new URL(archivePath, registryUrl).href } },
          },
        }),
      });
      return { integrity, archive };
    };

    registryServer = createServer((request, response) => {
      const route = routes.get(request.url?.replace(/%2f/gi, '/'));
      if (!route) {
        response.writeHead(404).end();
        return;
      }
      route.requests += 1;
      response.setHeader('Content-Type', route.contentType);
      response.end(route.body);
    });
    registryServer.listen(0, '127.0.0.1');
    await once(registryServer, 'listening');
    registryUrl = 'http://127.0.0.1:' + registryServer.address().port + '/';
    fixturePackage = servePackage(packageName, version, tarball);
    servePackage(esbuild.name, esbuild.version, fs.readFileSync(esbuildArchive));
  });

  afterAll(async () => {
    if (registryServer?.listening) await promisify(registryServer.close.bind(registryServer))();
  });

  afterEach(() => stopVerifier?.());

  const missingNpmEntry = lock => { delete lock.npm[npmEntry]; };
  const changeIntegrity = lock => {
    lock.npm[npmEntry].integrity = 'sha512-' + Buffer.alloc(64).toString('base64');
  };
  const missingNpmError = "Could not find '" + npmEntry + "' in the list of packages";
  const integrityError = /Tarball checksum did not match/;
  const offlineRegistry = 'http://127.0.0.1:0/';

  test.each([
    ['clean lock', {}, null],
    ['DEV API caller publication', { devPublication: true, bundle: true }, null],
    ['missing npm entry', { changeLock: missingNpmEntry }, missingNpmError],
    ['changed integrity hash', { changeLock: changeIntegrity, checkExitCode: true }, integrityError],
    ['clean lock in bundle mode', { bundle: true }, null],
    ['missing npm entry in bundle mode', { bundle: true, changeLock: missingNpmEntry }, missingNpmError],
    // Deno bundle reports the unresolved package after rejecting its tarball.
    ['changed integrity hash in bundle mode', { bundle: true, changeLock: changeIntegrity },
      "Could not resolve 'npm:" + npmEntry + "'"],
  ])('checks the frozen Edge lock with a %s', async (_label, options, errorPattern) => {
    const { bundle, changeLock, checkExitCode, devPublication } = options;
    const functionName = devPublication ? 'api-caller' : name;
    const controller = new AbortController();
    let verifierClosed;
    const fixture = temp();
    // Jest owns the case deadline. Close an interrupted child before removing the fixture.
    stopVerifier = () => {
      controller.abort();
      return verifierClosed;
    };
    const write = (file, contents) => {
      const target = path.join(fixture, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, contents);
    };
    try {
      const verifier = fs.readFileSync(path.join(root, script), 'utf8');
      write(script, verifier);
      write('config/edge/functions.json', JSON.stringify({
        use_api_bundle_limit_bytes: require('../../../config/edge/functions.json').use_api_bundle_limit_bytes,
        functions: [
          { name: functionName, enabled: true },
          { name: 'fixture-disabled', enabled: false },
        ],
      }));
      write(`supabase/functions/${functionName}/index.ts`, 'export { default } from "fixture-import";\n');
      write(`supabase/functions/${functionName}/deno.json`, JSON.stringify({
        imports: { 'fixture-import': `npm:${npmEntry}` },
      }));
      const lock = {
        version: JSON.parse(fs.readFileSync(path.join(root, 'deno.lock'), 'utf8')).version,
        specifiers: { [`npm:${npmEntry}`]: version },
        npm: { [npmEntry]: { integrity: fixturePackage.integrity } },
      };
      changeLock?.(lock);
      write('deno.lock', JSON.stringify(lock, null, 2) + '\n');

      const sha = 'a'.repeat(40);
      const workdir = 'frozen';
      const frozen = path.join(fixture, workdir);
      const manifest = path.join(frozen, 'SHA256SUMS');
      const runVerifier = async () => {
        controller.signal.throwIfAborted();
        try {
          const verifierProcess = exec(process.execPath, [script], {
            cwd: fixture,
            encoding: 'utf8',
            signal: controller.signal,
            env: {
              ...denoEnv,
              NPM_CONFIG_REGISTRY: registryUrl,
              npm_config_registry: registryUrl,
              HTTP_PROXY: offlineRegistry,
              HTTPS_PROXY: offlineRegistry,
              http_proxy: offlineRegistry,
              https_proxy: offlineRegistry,
              NO_PROXY: '127.0.0.1',
              no_proxy: '127.0.0.1',
              DEPLOY_ENV: devPublication ? 'dev' : '',
              EDGE_FROZEN_WORKDIR: bundle ? workdir : '',
              GITHUB_SHA: sha,
              GITHUB_STEP_SUMMARY: '',
            },
          });
          verifierClosed = new Promise(resolve => verifierProcess.child.once('close', resolve));
          const result = await verifierProcess;
          return { ...result, status: 0 };
        } catch (error) {
          if (typeof error.code !== 'number') throw error;
          return { stdout: error.stdout, stderr: error.stderr, status: error.code };
        }
      };
      const archiveRequests = fixturePackage.archive.requests;
      const result = await runVerifier();
      if (changeLock === changeIntegrity) {
        expect(fixturePackage.archive.requests).toBeGreaterThan(archiveRequests);
      }
      if (errorPattern) {
        const expectRejectedLock = ({ stderr, status }) => {
          expect(status).toBeGreaterThan(0);
          expect(stderr).toMatch(new RegExp(`^${name}: error:`, 'm'));
          expect(stderr).toMatch(errorPattern);
          expect(stderr).toContain(npmEntry);
        };
        expectRejectedLock(result);
        expect(fs.existsSync(manifest)).toBe(false);
        if (checkExitCode) {
          write(script, verifier.replace('process.exitCode = verify();', 'verify();'));
          const broken = await runVerifier();
          expect(broken.stderr).toMatch(errorPattern);
          expect(broken.status).toBe(0);
          expect(() => expectRejectedLock(broken)).toThrow();
        }
      } else {
        expect(result.stderr).toBe('');
        expect(result.stdout).toContain('Enabled functions: 1.');
        expect(result.status).toBe(0);
        if (bundle) expect(fs.existsSync(manifest)).toBe(true);
        if (devPublication) {
          const entrypoint = `supabase/functions/api-caller/index-${sha}.ts`;
          const wrapper = fs.readFileSync(path.join(frozen, entrypoint), 'utf8');
          expect(wrapper).toBe('import "./index.ts";\n');
          expect(fs.readFileSync(path.join(frozen, 'supabase/config.toml'), 'utf8'))
            .toContain(`[functions.api-caller]\nentrypoint = "./${entrypoint.slice('supabase/'.length)}"\n`);
          expect(fs.readFileSync(manifest, 'utf8'))
            .toContain(`${createHash('sha256').update(wrapper).digest('hex')}  ${entrypoint}\n`);
        }
      }
    } finally {
      await verifierClosed;
      stopVerifier = undefined;
      fs.rmSync(fixture, { recursive: true });
    }
  });
});
