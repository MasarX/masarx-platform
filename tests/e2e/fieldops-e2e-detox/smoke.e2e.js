const { by, device, element, waitFor } = require('detox');
const { nativeCase } = require('./native-case-evidence.cjs');

describe('FieldOps Android', () => {
  it('opens native sign-in on a clean launch with the system theme', () =>
    nativeCase('smoke', 'system-theme-launch', async stage => {
      stage('clean-system-theme-launch');
      await device.launchApp({ newInstance: true, delete: true });
      stage('native-sign-in', 'toBeVisible', 'mobile-signin-screen');
      await waitFor(element(by.id('mobile-signin-screen'))).toBeVisible().withTimeout(15_000);
    }));
});
