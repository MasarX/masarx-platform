const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const detox = require('detox');
const DetoxEnvironment = require('detox/runners/jest/testEnvironment');
const { readAndroidWindowHierarchy } = require('./android-window-hierarchy.cjs');

module.exports = class HostedDetoxEnvironment extends DetoxEnvironment {
  caseNumber = 0;

  async setup() {
    await super.setup();
    require('../../../scripts/ci-hosted/test-selection-guard.cjs').guardJestRetries(this.global);
  }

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
        writeFileSync(file, readAndroidWindowHierarchy());
      } catch {
        // The report marks cases for which neither capture returned a hierarchy.
      }
    }
  }
};
