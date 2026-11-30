const { by, device, element, waitFor } = require('detox');

describe('FieldOps Android', () => {
  it('opens the native sign-in screen', async () => {
    await device.launchApp({ newInstance: true });
    await waitFor(element(by.id('mobile-signin-screen'))).toBeVisible().withTimeout(15_000);
  });
});
