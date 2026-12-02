import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, fchmodSync, mkdtempSync, openSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const message = Symbol('safe error message');

function requireOutput(condition, reason) {
  if (!condition) throw { [message]: reason };
}

function inRepo(root, location) {
  const path = relative(root, location);
  return !isAbsolute(path) && path.split(sep)[0] !== '..';
}

function restrictWindowsAcl(path) {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = New-Object Security.AccessControl.FileSecurity
    $acl.SetAccessRuleProtection($true, $false)
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', 'Allow')
    $acl.SetAccessRule($rule)
    Set-Acl -LiteralPath $env:SWEEP_OUTPUT_PATH -AclObject $acl
  `], {
    env: { ...process.env, SWEEP_OUTPUT_PATH: path }, windowsHide: true, stdio: 'ignore', timeout: 15_000,
  });
  requireOutput(result.status === 0, 'Could not restrict the output file ACL.');
}

function saveCredentials(path, plaintext) {
  const fd = openSync(path, 'wx', 0o600);
  try {
    try {
      if (process.platform === 'win32') restrictWindowsAcl(path);
      else fchmodSync(fd, 0o600);
      writeFileSync(fd, plaintext);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  } finally {
    plaintext.fill(0);
  }
}

function decrypt(key, source, input) {
  const decrypted = spawnSync('openssl', [
    'cms', '-decrypt', '-binary', '-inform', 'DER', ...source,
    '-inkey', resolve(key), '-recip', fileURLToPath(new URL('../../config/dev/sweep-recipient.crt', import.meta.url)),
  ], { input, windowsHide: true, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'ignore'], timeout: 15_000 });
  requireOutput(decrypted.status === 0 && decrypted.stdout?.length > 0, 'Could not decrypt the sweep artifact.');
  return decrypted.stdout;
}

function main() {
  const { values: { run, key, out, owner } } = parseArgs({
    options: { run: { type: 'string' }, key: { type: 'string' }, out: { type: 'string' }, owner: { type: 'boolean' } },
  });
  requireOutput(/^\d+$/.test(run ?? '') && key && out, 'Use --run <id> --key <path> --out <path> [--owner].');

  const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
  const path = resolve(out);
  requireOutput(!inRepo(root, path), 'Choose an output path outside the repository.');
  const parent = realpathSync(dirname(path));
  requireOutput(!inRepo(root, parent), 'Choose an output path outside the repository.');
  for (let directory = parent; ; directory = dirname(directory)) {
    requireOutput(!existsSync(join(directory, '.git')), 'Choose an output path outside Git worktrees.');
    if (directory === dirname(directory)) break;
  }
  const output = join(parent, basename(path));
  requireOutput(!existsSync(output), 'Choose a new output file.');

  const directory = mkdtempSync(join(tmpdir(), 'masarx-sweep-'));
  try {
    const download = spawnSync(process.env.GH_CLI || 'gh', [
      'run', 'download', run, '--repo', 'MasarX/masarx-platform', '--name', 'dev-sweep-credentials', '--dir', directory,
    ], { windowsHide: true, stdio: 'ignore', timeout: 60_000 });
    requireOutput(download.status === 0, 'Could not download the encrypted sweep artifact.');

    const plaintext = decrypt(key, ['-in', join(directory, 'dev-sweep-credentials.cms')]);
    try {
      const { owner_accounts_cms: ownerEnvelope, ...sweep } = JSON.parse(plaintext);
      if (owner) {
        requireOutput(typeof ownerEnvelope === 'string', 'This run has no new owner credentials.');
        saveCredentials(output, decrypt(key, [], Buffer.from(ownerEnvelope, 'base64')));
      } else {
        saveCredentials(output, ownerEnvelope === undefined ? plaintext : Buffer.from(JSON.stringify(sweep)));
      }
    } finally {
      plaintext.fill(0);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(error?.[message] ?? 'Could not fetch or save sweep credentials.');
  process.exitCode = 1;
}
