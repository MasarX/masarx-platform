const { by, device, element, waitFor } = require('detox');

describe('FieldOps Android', () => {
  it('opens native sign-in on a clean launch with the system theme', async () => {
    await device.launchApp({ newInstance: true, delete: true });
    await waitFor(element(by.id('mobile-signin-screen'))).toBeVisible().withTimeout(15_000);
  });
});
