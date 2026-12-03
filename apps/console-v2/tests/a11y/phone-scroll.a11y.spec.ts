import { test, expect, type Page } from '@playwright/test';

// #433: below the 720 px breakpoint the document scrolls, not a box inside the shell (WCAG 1.4.10).
// A tall spacer goes into the page area, then every ancestor up to <body> must leave vertical
// overflow visible, and the window itself must scroll.
const PHONES = [360, 390] as const;
const LOCALES = ['en', 'ar'] as const;
const THEMES = ['light', 'dark'] as const;

async function openAt(page: Page, route: string, width: number, locale: string, theme: string) {
  await page.setViewportSize({ width, height: 844 });
  await page.addInitScript(
    ([t, l]) => {
      localStorage.setItem('console-v2.theme', t);
      localStorage.setItem('console-v2.locale', l);
    },
    [theme, locale]
  );
  await page.goto(route, { waitUntil: 'load', timeout: 45_000 });
  await expect(page.locator('html')).toHaveAttribute('lang', locale);
  await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
}

// Appends the spacer to `host` and reports the scroll boxes between it and <body>.
async function scrollFacts(page: Page, host: string) {
  return page.evaluate((selector) => {
    const target = document.querySelector(selector);
    if (!target) throw new Error(`missing ${selector}`);
    const spacer = document.createElement('div');
    spacer.style.height = '3000px';
    target.appendChild(spacer);
    const boxes: string[] = [];
    for (let el: Element | null = target; el && el !== document.body; el = el.parentElement) {
      const overflowY = getComputedStyle(el).overflowY;
      if (overflowY !== 'visible' && overflowY !== 'clip') boxes.push(`${el.tagName.toLowerCase()}.${el.className} ${overflowY}`);
    }
    window.scrollTo({ top: 400, behavior: 'instant' });
    return { boxes, scrollY: window.scrollY };
  }, host);
}

for (const width of PHONES) {
  for (const locale of LOCALES) {
    for (const theme of THEMES) {
      const id = `${width} ${locale} ${theme}`;

      test(`phone scroll ${id}: signed-in pages scroll the document`, async ({ page }) => {
        await openAt(page, '/operate/shipments', width, locale, theme);
        await expect(page.locator('main .main__inner > *').first()).toBeVisible();
        const facts = await scrollFacts(page, 'main .main__inner');
        expect(facts.boxes, 'no inner scroll box around the page').toEqual([]);
        expect(facts.scrollY, 'the window scrolls').toBe(400);
        // The top bar stays in view. The status bar ends the page, so it never covers page
        // content (a pinned bar hides targets at the viewport bottom, WCAG 2.5.8).
        const chrome = await page.evaluate(() => ({
          top: document.querySelector('.topbar')!.getBoundingClientRect().top,
          statusTop: document.querySelector('.statusbar')!.getBoundingClientRect().top,
          pageBottom: document.querySelector('main')!.getBoundingClientRect().bottom,
        }));
        expect(Math.round(chrome.top)).toBe(0);
        expect(chrome.statusTop, 'the status bar sits below the page area').toBeGreaterThanOrEqual(chrome.pageBottom - 1);
      });

      test(`phone scroll ${id}: signed-out sign-in scrolls the document`, async ({ page }) => {
        await openAt(page, '/login', width, locale, theme);
        // `login-module` wraps every sign-in state; this seed-mode server has no auth client, so it
        // shows the not-ready state rather than the form.
        await expect(page.getByTestId('login-module')).toBeVisible();
        const facts = await scrollFacts(page, '[data-testid="login-module"]');
        expect(facts.boxes, 'no inner scroll box around the form').toEqual([]);
        expect(facts.scrollY, 'the window scrolls').toBe(400);
      });
    }
  }
}

test('desktop keeps the shell frame: the page area scrolls inside the shell', async ({ page }) => {
  await openAt(page, '/operate/shipments', 1440, 'en', 'light');
  await expect(page.locator('main .main__inner > *').first()).toBeVisible();
  const facts = await scrollFacts(page, 'main .main__inner');
  expect(facts.boxes[0]).toMatch(/^div\.main__inner auto$/);
  expect(facts.scrollY).toBe(0);
});
