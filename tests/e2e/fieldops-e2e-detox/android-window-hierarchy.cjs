const { spawnSync } = require('node:child_process');

function readAndroidWindowHierarchy() {
  const { status, stdout } = spawnSync('adb', ['-e', 'exec-out', 'uiautomator', 'dump', '/dev/tty'], {
    encoding: 'utf8', timeout: 5000,
  });
  const hierarchy = status === 0 && stdout.match(/<hierarchy\b[\s\S]*<\/hierarchy>/)?.[0];
  if (!hierarchy) throw new Error('Android accessibility hierarchy is unavailable');
  return hierarchy;
}

module.exports = { readAndroidWindowHierarchy };
