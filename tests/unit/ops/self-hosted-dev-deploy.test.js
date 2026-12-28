const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readConfig, run } = require('../../../scripts/deploy/self-hosted-dev.cjs');

function env(overrides = {}) {
  return {
    DEV_DEPLOY_TARGET: 'self-hosted',
    DEV_SELF_HOSTED_SSH_HOST: 'configured-host',
    DEV_SELF_HOSTED_SSH_PORT: '2222',
    DEV_SELF_HOSTED_SSH_USER: 'deployer',
    DEV_SELF_HOSTED_REMOTE_ROOT: '/srv/masarx/releases',
    DEV_SELF_HOSTED_DEPLOY_COMMAND: '/usr/local/bin/deploy-masarx-dev',
    DEV_SELF_HOSTED_SSH_PRIVATE_KEY: 'synthetic-key',
    DEV_SELF_HOSTED_SSH_KNOWN_HOSTS: 'synthetic-known-host',
    DEV_SELF_HOSTED_KEY_FILE: '/tmp/key',
    DEV_SELF_HOSTED_KNOWN_HOSTS_FILE: '/tmp/known_hosts',
    ...overrides,
  };
}

describe('self-hosted DEV deploy contract', () => {
  test('accepts generic environment configuration without embedding target details', () => {
    expect(readConfig(env())).toMatchObject({
      target: 'self-hosted',
      host: 'configured-host',
      port: '2222',
      remoteRoot: '/srv/masarx/releases',
    });
  });

  test('rejects malformed ports and non-absolute host deploy commands', () => {
    expect(() => readConfig(env({ DEV_SELF_HOSTED_SSH_PORT: '0' }))).toThrow(/PORT/);
    expect(() => readConfig(env({ DEV_SELF_HOSTED_DEPLOY_COMMAND: 'deploy' }))).toThrow(/COMMAND/);
    expect(() => readConfig(env({ DEV_SELF_HOSTED_SSH_HOST: 'host;evil' }))).toThrow(/HOST/);
  });

  test('copies the immutable archive then invokes the host-side deploy command', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'self-hosted-dev-'));
    const archive = path.join(directory, 'release.tar.gz');
    fs.writeFileSync(archive, 'synthetic');
    const calls = [];
    const fakeRun = (command, args) => {
      calls.push({ command, args });
      return { status: 0 };
    };
    try {
      const result = run({ env: env(), archive, sha: 'a'.repeat(40), run: fakeRun });
      expect(result.remoteArchive).toBe('/srv/masarx/releases/masarx-release-' + 'a'.repeat(40) + '.tar.gz');
      expect(calls).toHaveLength(2);
      expect(calls[0].command).toBe('scp');
      expect(calls[1].command).toBe('ssh');
      expect(calls[1].args.at(-1)).toContain("'/usr/local/bin/deploy-masarx-dev'");
      expect(calls[1].args.at(-1)).toContain("'" + 'a'.repeat(40) + "'");
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
