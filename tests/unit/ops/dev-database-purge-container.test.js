'use strict';

const { randomUUID } = require('node:crypto');
const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const {
  cachedImages,
  defaultLockDir,
  ensureImage,
  pullMirrors,
} = require('./dev-database-purge-container.cjs');

const [gcrMirror, ecrMirror, canonicalPostgres] = cachedImages;

function withTempLockDir(fn) {
  const baseDir = mkdtempSync(path.join(tmpdir(), 'dev-purge-lock-unit-'));
  const lockDir = path.join(baseDir, 'pull.lock');
  try {
    return fn(lockDir, baseDir);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
}

describe('dev-database-purge-container image cache and pull serialization', () => {
  test('checks local cache in mirror.gcr.io, ECR Public, canonical postgres order without locking or pulling', () => {
    for (const target of [gcrMirror, ecrMirror, canonicalPostgres]) {
      withTempLockDir((lockDir) => {
        const calls = [];
        const docker = (args) => {
          calls.push(args);
          if (args[0] === 'image' && args[1] === 'inspect') {
            return { status: args[2] === target ? 0 : 1, stdout: '', stderr: '' };
          }
          throw new Error(`Unexpected docker command: ${args.join(' ')}`);
        };

        const resolved = ensureImage(docker, { lockDir });
        expect(resolved).toBe(target);
        expect(existsSync(lockDir)).toBe(false);
        expect(calls).toEqual(
          cachedImages
            .slice(0, cachedImages.indexOf(target) + 1)
            .map((ref) => ['image', 'inspect', ref]),
        );
      });
    }
  });

  test('pulls from mirror.gcr.io primary with 90s timeout on a cold cache and releases the lock', () => {
    withTempLockDir((lockDir) => {
      const pullCalls = [];
      let lockExistedDuringPull = false;
      const docker = (args, _env, timeout) => {
        if (args[0] === 'image' && args[1] === 'inspect') {
          return { status: 1, stdout: '', stderr: 'no such image' };
        }
        if (args[0] === 'pull') {
          lockExistedDuringPull = existsSync(path.join(lockDir, 'owner.json'));
          pullCalls.push({ ref: args[1], timeout });
          return { status: 0, stdout: 'pulled', stderr: '' };
        }
        throw new Error(`Unexpected docker command: ${args.join(' ')}`);
      };

      const resolved = ensureImage(docker, { lockDir });
      expect(resolved).toBe(gcrMirror);
      expect(lockExistedDuringPull).toBe(true);
      expect(existsSync(lockDir)).toBe(false);
      expect(pullCalls).toEqual([{ ref: gcrMirror, timeout: 90_000 }]);
    });
  });

  test('fails over immediately from mirror.gcr.io to ECR Public on rate limit or timeout', () => {
    withTempLockDir((lockDir) => {
      const pulls = [];
      const delays = [];
      const docker = (args) => {
        if (args[0] === 'image' && args[1] === 'inspect') {
          return { status: 1, stdout: '', stderr: '' };
        }
        if (args[0] === 'pull') {
          pulls.push(args[1]);
          if (args[1] === gcrMirror) {
            return { status: 125, stdout: '', stderr: 'toomanyrequests: Rate exceeded' };
          }
          return { status: 0, stdout: 'ok', stderr: '' };
        }
        throw new Error(`Unexpected docker command: ${args.join(' ')}`);
      };

      const resolved = ensureImage(docker, {
        lockDir,
        pace: (ms) => delays.push(ms),
      });
      expect(resolved).toBe(ecrMirror);
      expect(pulls).toEqual([gcrMirror, ecrMirror]);
      expect(delays).toEqual([]);
      expect(existsSync(lockDir)).toBe(false);
    });

    withTempLockDir((lockDir) => {
      const pulls = [];
      const docker = (args) => {
        if (args[0] === 'image' && args[1] === 'inspect') {
          return { status: 1, stdout: '', stderr: '' };
        }
        if (args[0] === 'pull') {
          pulls.push(args[1]);
          if (args[1] === gcrMirror) {
            const err = new Error('pull timed out');
            err.code = 'ETIMEDOUT';
            throw err;
          }
          return { status: 0, stdout: 'ok', stderr: '' };
        }
        throw new Error(`Unexpected docker command: ${args.join(' ')}`);
      };

      const resolved = ensureImage(docker, { lockDir, pace: () => {} });
      expect(resolved).toBe(ecrMirror);
      expect(pulls).toEqual([gcrMirror, ecrMirror]);
    });
  });

  test('retries alternating mirrors with bounded backoff and fails loud when all attempts fail', () => {
    withTempLockDir((lockDir) => {
      const pulls = [];
      const delays = [];
      const docker = (args) => {
        if (args[0] === 'image' && args[1] === 'inspect') {
          return { status: 1, stdout: '', stderr: '' };
        }
        if (args[0] === 'pull') {
          pulls.push(args[1]);
          return { status: 125, stdout: '', stderr: `failed ${args[1]}` };
        }
        throw new Error(`Unexpected docker command: ${args.join(' ')}`);
      };

      expect(() => ensureImage(docker, {
        lockDir,
        retryDelaysMs: [1_000, 2_000],
        pace: (ms) => delays.push(ms),
      })).toThrow(/Failed to pull pinned PostgreSQL image from mirrors/);

      expect(pulls).toEqual([
        pullMirrors[0], pullMirrors[1],
        pullMirrors[0], pullMirrors[1],
        pullMirrors[0], pullMirrors[1],
      ]);
      expect(delays).toEqual([1_000, 2_000]);
      expect(existsSync(lockDir)).toBe(false);
    });
  });

  test('waits when another live worker holds the lock and reuses the populated cache without pulling', () => {
    withTempLockDir((lockDir) => {
      let currentTime = 1_000_000;
      let cachePopulated = false;
      const delays = [];

      mkdirSync(lockDir);
      writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({
        pid: process.pid,
        token: 'other-worker',
        createdAt: currentTime,
      }));

      const docker = (args) => {
        if (args[0] === 'image' && args[1] === 'inspect') {
          return {
            status: cachePopulated && args[2] === gcrMirror ? 0 : 1,
            stdout: '',
            stderr: '',
          };
        }
        throw new Error(`Waiting worker must not pull: ${args.join(' ')}`);
      };

      const resolved = ensureImage(docker, {
        lockDir,
        pollMs: 200,
        now: () => currentTime,
        isPidAlive: () => true,
        pace: (ms) => {
          delays.push(ms);
          currentTime += ms;
          if (delays.length === 2) {
            cachePopulated = true;
            rmSync(lockDir, { recursive: true, force: true });
          }
        },
      });

      expect(resolved).toBe(gcrMirror);
      expect(delays).toEqual([200, 200]);
      expect(existsSync(lockDir)).toBe(false);
    });
  });

  test('re-checks local cache inside the lock so a follower never issues a second pull', () => {
    withTempLockDir((lockDir) => {
      let inspectCount = 0;
      const docker = (args) => {
        if (args[0] === 'image' && args[1] === 'inspect') {
          inspectCount += 1;
          // Miss all 3 fast-path checks, then hit mirror.gcr.io on the first inside-lock check.
          const hit = inspectCount > cachedImages.length && args[2] === gcrMirror;
          return { status: hit ? 0 : 1, stdout: '', stderr: '' };
        }
        throw new Error(`Follower must not pull after cache populates: ${args.join(' ')}`);
      };

      const resolved = ensureImage(docker, { lockDir });
      expect(resolved).toBe(gcrMirror);
      expect(existsSync(lockDir)).toBe(false);
    });
  });

  test('reclaims a stale lock left by a dead PID or expired timestamp', () => {
    withTempLockDir((lockDir) => {
      const currentTime = 2_000_000;
      mkdirSync(lockDir);
      writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({
        pid: 999_999,
        token: 'dead-worker',
        createdAt: currentTime,
      }));

      const pulls = [];
      const docker = (args) => {
        if (args[0] === 'image' && args[1] === 'inspect') return { status: 1, stdout: '', stderr: '' };
        if (args[0] === 'pull') {
          pulls.push(args[1]);
          return { status: 0, stdout: '', stderr: '' };
        }
        throw new Error(`Unexpected docker command: ${args.join(' ')}`);
      };

      const resolved = ensureImage(docker, {
        lockDir,
        now: () => currentTime,
        isPidAlive: () => false,
      });

      expect(resolved).toBe(gcrMirror);
      expect(pulls).toEqual([gcrMirror]);
      expect(existsSync(lockDir)).toBe(false);
    });

    withTempLockDir((lockDir) => {
      const currentTime = 5_000_000;
      mkdirSync(lockDir);
      const staleDate = new Date(currentTime - 130_000);
      utimesSync(lockDir, staleDate, staleDate);

      const pulls = [];
      const docker = (args) => {
        if (args[0] === 'image' && args[1] === 'inspect') return { status: 1, stdout: '', stderr: '' };
        if (args[0] === 'pull') {
          pulls.push(args[1]);
          return { status: 0, stdout: '', stderr: '' };
        }
        throw new Error(`Unexpected docker command: ${args.join(' ')}`);
      };

      const resolved = ensureImage(docker, {
        lockDir,
        staleLockMs: 120_000,
        now: () => currentTime,
        isPidAlive: () => true,
      });

      expect(resolved).toBe(gcrMirror);
      expect(pulls).toEqual([gcrMirror]);
      expect(existsSync(lockDir)).toBe(false);
    });
  });

  test('works under Jest isolation when lockDir sits directly inside os.tmpdir() like defaultLockDir', () => {
    expect(path.dirname(defaultLockDir)).toBe(tmpdir());
    const lockDir = path.join(tmpdir(), `dev-purge-pull-isolation-${randomUUID()}.lock`);
    try {
      const pulls = [];
      const docker = (args) => {
        if (args[0] === 'image' && args[1] === 'inspect') return { status: 1, stdout: '', stderr: '' };
        if (args[0] === 'pull') {
          pulls.push(args[1]);
          return { status: 0, stdout: 'pulled', stderr: '' };
        }
        throw new Error(`Unexpected docker command: ${args.join(' ')}`);
      };

      expect(ensureImage(docker, { lockDir })).toBe(gcrMirror);
      expect(pulls).toEqual([gcrMirror]);
      expect(existsSync(lockDir)).toBe(false);

      // Also verify stale-lock reclaim (renameSync + rmSync) directly under os.tmpdir().
      mkdirSync(lockDir);
      writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({
        pid: 999_999,
        token: 'dead-worker',
        createdAt: 1_000,
      }));
      expect(ensureImage(docker, { lockDir, isPidAlive: () => false })).toBe(gcrMirror);
      expect(pulls).toEqual([gcrMirror, gcrMirror]);
      expect(existsSync(lockDir)).toBe(false);
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
  });

  test('rehearse helper always launches docker run with --pull=never and never skips cache checks under Jest', () => {
    const source = readFileSync(path.join(__dirname, 'dev-database-purge-container.cjs'), 'utf8');
    expect(source).toContain("docker(['run', '-d', '--pull=never',");
    expect(source).not.toMatch(/underJest\s*\?\s*undefined/);
    expect(pullMirrors).toEqual([gcrMirror, ecrMirror]);
    expect(cachedImages).toEqual([gcrMirror, ecrMirror, canonicalPostgres]);
  });
});
