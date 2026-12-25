import { expect, type Page } from '@playwright/test';

const turnstileTestToken = '1x00000000000000000000AA';

const siteText = {
  en: {
    home: '/?motion=off',
    track: 'Track shipment',
    reference: 'Tracking or order reference',
    continue: 'Continue',
    digits: 'Last 3 mobile digits',
    open: 'Open tracking',
    proof: 'Proof of delivery',
    openPhoto: /^Open delivery photo/,
    photo: 'Delivery photo',
    openSignature: /^Open signature/,
    signature: 'Signature',
    close: 'Close',
    status: { pending: 'Pending', out_for_delivery: 'Out for delivery', delivered: 'Delivered' },
  },
  ar: {
    home: '/ar/?motion=off',
    track: 'تتبع الشحنة',
    reference: 'رقم التتبع أو مرجع الطلب',
    continue: 'متابعة',
    digits: 'آخر 3 أرقام من الجوال',
    open: 'افتح التتبع',
    proof: 'إثبات التسليم',
    openPhoto: /^افتح صورة التسليم/,
    photo: 'صورة التسليم',
    openSignature: /^افتح التوقيع/,
    signature: 'التوقيع',
    close: 'إغلاق',
    status: { pending: 'قيد الانتظار', out_for_delivery: 'خرجت للتسليم', delivered: 'تم التسليم' },
  },
} as const;

/** Cloudflare's script is the only stand-in; our own endpoint still checks the token it returns. */
async function standInForTurnstile(page: Page) {
  await page.route('https://challenges.cloudflare.com/turnstile/**', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: `(() => {
      const widgets = new Map();
      const issue = ({ host, options }) => {
        host.innerHTML = '<input type="hidden" name="cf-turnstile-response" value="${turnstileTestToken}">';
        options.callback?.('${turnstileTestToken}');
      };
      window.turnstile = {
        render(host, options = {}) {
          const id = 'widget-' + (widgets.size + 1);
          widgets.set(id, { host, options });
          issue(widgets.get(id));
          return id;
        },
        reset(id) { if (widgets.has(id)) issue(widgets.get(id)); },
        remove(id) { widgets.delete(id); },
      };
    })();`,
  }));
}

/** A recipient, starting on the public home page, looks up a shipment and reads its status. */
export async function trackShipment(page: Page, { baseURL, language, trackingNumber, phoneLast3, status }: {
  baseURL: string;
  language: 'en' | 'ar';
  trackingNumber: string;
  phoneLast3: string;
  status: keyof typeof siteText.en.status;
}) {
  const text = siteText[language];
  await standInForTurnstile(page);
  await page.goto(new URL(text.home, baseURL).href);
  await expect(page.locator('html')).toHaveAttribute('dir', language === 'ar' ? 'rtl' : 'ltr');
  await page.getByRole('banner').getByRole('link', { name: text.track, exact: true }).first().click();

  await page.getByRole('searchbox', { name: text.reference, exact: true }).fill(trackingNumber);
  await page.getByRole('button', { name: text.continue, exact: true }).click();
  await page.getByRole('textbox', { name: text.digits, exact: true }).fill(phoneLast3);
  await page.getByRole('button', { name: text.open, exact: true }).click();

  await expect(page.getByRole('definition').getByText(trackingNumber, { exact: true })).toBeVisible();
  await expect(page.locator('[data-track-shipment-status]')).toHaveText(text.status[status]);

  const proof = page.getByRole('article', { name: text.proof, exact: true });
  if (status !== 'delivered') {
    await expect(proof).toBeHidden();
    return;
  }
  await expect(proof).toBeVisible();
  for (const [open, title] of [[text.openPhoto, text.photo], [text.openSignature, text.signature]] as const) {
    await proof.getByRole('button', { name: open }).click();
    const dialog = page.getByRole('dialog', { name: title, exact: true });
    await expect(dialog.getByRole('img')).toBeVisible();
    await expect.poll(() => dialog.getByRole('img').evaluate((image: HTMLImageElement) => image.naturalWidth))
      .toBeGreaterThan(0);
    await dialog.getByRole('button', { name: text.close, exact: true }).click();
    await expect(dialog).toBeHidden();
  }
}
