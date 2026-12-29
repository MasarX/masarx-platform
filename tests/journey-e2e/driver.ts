import { expect, type Locator, type Page } from '@playwright/test';

import { AR_STRINGS, EN_STRINGS } from '../../apps/fieldops/src/i18n';
import { MOBILE_V2_KV_KEYS } from '../../apps/fieldops/src/mobile-v2-display-prefs';

const app = {
  en: { strings: EN_STRINGS, locale: 'en-US', route: 'Route', first: '1' },
  ar: { strings: AR_STRINGS, locale: 'ar-SA', route: 'المسار', first: '١' },
} as const;

async function savedBy(page: Page, rpc: string, button: Locator) {
  const [response] = await Promise.all([
    page.waitForResponse((reply) => new URL(reply.url()).pathname.endsWith(`/rpc/${rpc}`)
      && reply.request().method() === 'POST'),
    button.click(),
  ]);
  expect(response.status(), `${rpc}: ${await response.text()}`).toBe(200);
}

/**
 * A driver signs in, scans the parcel out, starts the route and delivers with a photo and a signature.
 * `onTheRoad` runs after the route has left and before the driver reaches the stop.
 */
export async function deliverShipment(page: Page, { baseURL, language, driver, trackingNumber, recipientName, onTheRoad }: {
  baseURL: string;
  language: 'en' | 'ar';
  driver: { email: string; password: string };
  trackingNumber: string;
  recipientName: string;
  onTheRoad: () => Promise<void>;
}) {
  const { strings, locale, route, first } = app[language];
  const { delivered, loaderScan, pod, stop } = strings;
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const openRoute = () => page.getByRole('tab', { name: route, exact: true }).click();
  const isolate = (value: string) => (language === 'ar' ? `\u2068${value}\u2069` : value);
  const assignedStop = button(strings.route.stopA11y
    .replace('{seq}', isolate(first)).replace('{customer}', isolate(recipientName)));
  const next = (step: string) => button(pod.captureContinue.replace('{step}', step));

  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [MOBILE_V2_KV_KEYS.locale, locale]);
  await page.goto(baseURL);
  await page.getByTestId('mobile-signin-email').fill(driver.email);
  await page.getByTestId('mobile-signin-password').fill(driver.password);
  await page.getByTestId('mobile-signin-submit').click();
  await openRoute();
  await expect(assignedStop).toBeVisible();

  // The route cannot leave until every parcel on it has a load scan.
  const depart = page.getByTestId('mobile-v2-route-confirm-departure');
  await expect(depart).toBeDisabled();
  await button(strings.detail.scanParcel).click();
  await page.getByRole('radio', { name: loaderScan.actions.load, exact: true }).click();
  await page.getByRole('textbox', { name: loaderScan.barcodeInput, exact: true }).fill(trackingNumber);
  await button(loaderScan.addScanLabel).click();
  await savedBy(page, 'record_scan_event_v1', button(loaderScan.submitScanOne));
  await openRoute();
  page.once('dialog', (dialog) => dialog.accept());
  await savedBy(page, 'ui_confirm_route_run_departure_v1', depart);
  await expect(page.getByText(strings.route.departureConfirmed, { exact: true }).first()).toBeVisible();
  await onTheRoad();

  await assignedStop.click();
  await button(stop.startDelivery).click();
  await page.getByTestId('mobile-v2-pod-handover').click();
  const recipientModeName = [pod.modeRecipient, pod.modeRecipientSub].filter(Boolean).join(', ');
  await page.getByRole('radio', { name: recipientModeName, exact: true }).click();
  await button(pod.handoverUse).click();
  await button(pod.confirmAllParcels).click();
  await next(pod.methodPhoto).click();

  await button(pod.capturePhotoA11y).click();
  await expect(page.locator('video')).toHaveJSProperty('readyState', 4);
  await savedBy(page, 'register_mobile_artifact_v1', button(pod.captureEvidence));
  await next(pod.methodSig).click();

  const pad = page.getByText(pod.signHere, { exact: true }).locator('../..');
  await pad.scrollIntoViewIfNeeded();
  const { x, y, width, height } = (await pad.boundingBox())!;
  await page.mouse.move(x + width * 0.25, y + height * 0.5);
  await page.mouse.down();
  await page.mouse.move(x + width * 0.75, y + height * 0.6, { steps: 5 });
  await page.mouse.up();
  await savedBy(page, 'register_mobile_artifact_v1', button(pod.registerSignature));
  await savedBy(page, 'submit_fieldops_proof_v1', button(pod.commit));

  await expect(button(delivered.backToTasks)).toBeVisible();
  await page.reload();
  await openRoute();
  await assignedStop.click();
  await expect(button(stop.deliveryCompleted)).toBeVisible();
}
