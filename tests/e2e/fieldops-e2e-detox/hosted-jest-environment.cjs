const { execFileSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const detox = require('detox');
const DetoxEnvironment = require('detox/runners/jest/testEnvironment');

module.exports = class HostedDetoxEnvironment extends DetoxEnvironment {
  caseNumber = 0;

  async handleTestEvent(event, state) {
    await super.handleTestEvent(event, state);
    if (event.name !== 'test_done') return;
    const caseNumber = ++this.caseNumber;
    if (event.test.errors.length === 0) return;

    const file = join(process.env.FIELDOPS_DETOX_RAW, `case-${caseNumber}.xml`);
    // Android has a Detox hierarchy API, but its automatic hierarchy plugin is iOS-only.
    try {
      writeFileSync(file, await Promise.race([
        detox.device.generateViewHierarchyXml(),
        new Promise((_, reject) => {
          // eslint-disable-next-line no-restricted-syntax -- Enforce a deadline for collecting the hierarchy diagnostic.
          const timer = setTimeout(() => reject(new Error('Hierarchy capture timed out')), 5000);
          timer.unref();
        }),
      ]));
    } catch {
      // The app hierarchy cannot be queried if launch failed. Read the visible system window.
      try {
        const output = execFileSync('adb', ['-e', 'exec-out', 'uiautomator', 'dump', '/dev/tty'], {
          encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
        });
        const hierarchy = output.match(/<hierarchy\b[\s\S]*<\/hierarchy>/)?.[0];
        if (hierarchy) writeFileSync(file, hierarchy);
      } catch {
        // The report marks cases for which neither capture returned a hierarchy.
      }
    }
  }
};
