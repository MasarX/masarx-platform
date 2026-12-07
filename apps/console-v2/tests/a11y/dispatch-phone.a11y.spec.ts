import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

// #466: Phone-width single-pane Dispatch layout (<= 720px PHONE_QUERY) across
// EN/AR RTL and light/dark themes: zero horizontal overflow, single visible pane,
// 44px primary touch targets, 24px chips, freshness & action reachability, and axe-core.
const LOCALES = ['en', 'ar'] as const;
const THEMES = ['light', 'dark'] as const;

async function openDispatchPhone(page: Page, width: number, locale: 'en' | 'ar', theme: 'light' | 'dark') {
  await page.setViewportSize({ width, height: 844 });
  await page.addInitScript(
    ([t, l]) => {
      localStorage.clear();
      localStorage.setItem('console-v2.theme', t);
      localStorage.setItem('console-v2.locale', l);
    },
    [theme, locale],
  );
  await page.goto('/operate/dispatch', { waitUntil: 'load', timeout: 45_000 });
  await expect(page.locator('html')).toHaveAttribute('lang', locale);
  await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await expect(page.locator('main .state--loading')).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByTestId('dispatch-phone-layout')).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

async function expectNoHorizontalOverflow(page: Page, context: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    metrics.scrollWidth,
    `${context}: horizontal overflow (${metrics.scrollWidth}px > ${metrics.innerWidth}px)`,
  ).toBeLessThanOrEqual(metrics.innerWidth + 1);
}

async function expectSingleVisiblePane(page: Page, activeTestId: string) {
  const states = await page.evaluate(() => {
    return Array.from(document.querySelectorAll<HTMLElement>('[role="tabpanel"]')).map((panel) => ({
      testId: panel.dataset.testid ?? '',
      hidden: panel.hidden,
      visible: getComputedStyle(panel).display !== 'none' && panel.getBoundingClientRect().height > 0,
    }));
  });
  expect(states).toHaveLength(3);
  const visible = states.filter((panel) => panel.visible && !panel.hidden);
  expect(visible.map((panel) => panel.testId)).toEqual([activeTestId]);
}

async function expectTouchTargets(page: Page, context: string) {
  const results = await page.evaluate(() => {
    const primarySelector = [
      '.dispatch-tab',
      '.dispatch-kpi-disclosure > summary',
      '.page--dispatch .page-header__actions > span > .btn',
      '.dispatch-phone .pane__refresh',
      '.dispatch-phone .run-row__actions .btn',
      '.dispatch-phone .stop-actions-grid .btn',
      '.dispatch-phone .stop-stepper__btn',
      '.dispatch-phone .stop-card__tracking-btn',
      '.dispatch-phone .dispatch-disclosure > summary',
      '.dispatch-phone .map-preview-card .btn',
    ].join(', ');

    const primaryFailures: Array<{ selector: string; width: number; height: number }> = [];
    for (const el of document.querySelectorAll<HTMLElement>(primarySelector)) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      if (rect.width < 43.5 || rect.height < 43.5) {
        primaryFailures.push({
          selector: `${el.tagName.toLowerCase()}.${el.className}`,
          width: Math.round(rect.width * 10) / 10,
          height: Math.round(rect.height * 10) / 10,
        });
      }
    }

    const chipFailures: Array<{ text: string; height: number }> = [];
    for (const chip of document.querySelectorAll<HTMLElement>('.page--dispatch .chip')) {
      const rect = chip.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      if (rect.height < 23.5) {
        chipFailures.push({
          text: (chip.textContent ?? '').trim(),
          height: Math.round(rect.height * 10) / 10,
        });
      }
    }

    const mapBtnFailures: Array<{ label: string; width: number; height: number }> = [];
    for (const btn of document.querySelectorAll<HTMLElement>('.dispatch-phone .geo-point-map__btn')) {
      const rect = btn.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      if (rect.width < 35.5 || rect.height < 35.5) {
        mapBtnFailures.push({
          label: btn.getAttribute('aria-label') ?? '',
          width: Math.round(rect.width * 10) / 10,
          height: Math.round(rect.height * 10) / 10,
        });
      }
    }

    return { primaryFailures, chipFailures, mapBtnFailures };
  });

  expect(results.primaryFailures, `${context}: primary targets >= 44px`).toEqual([]);
  expect(results.chipFailures, `${context}: chips >= 24px`).toEqual([]);
  expect(results.mapBtnFailures, `${context}: map buttons >= 36px`).toEqual([]);
}

async function expectNoSeriousAxeViolations(page: Page, context: string) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa'])
    .disableRules(['region'])
    .analyze();
  const seriousOrCritical = results.violations.filter(
    (v) => v.impact === 'serious' || v.impact === 'critical',
  );
  expect(
    seriousOrCritical.map((v) => `${v.impact}:${v.id}:${v.nodes[0]?.target?.join(' ') ?? ''}`),
    `${context}: serious/critical axe violations`,
  ).toEqual([]);
}

for (const locale of LOCALES) {
  for (const theme of THEMES) {
    const id = `390 ${locale} ${theme}`;

    test(`dispatch phone ${id}: single-pane layout, touch targets, reachability, and axe`, async ({
      page,
    }) => {
      await openDispatchPhone(page, 390, locale, theme);

      // Collapsed KPI summary above the sticky tablist
      const kpiDisclosure = page.getByTestId('dispatch-kpi-disclosure');
      await expect(kpiDisclosure).toBeVisible();
      await expect(kpiDisclosure).toHaveJSProperty('open', false);

      // Pane 1: Runs
      await expectSingleVisiblePane(page, 'dispatch-phone-panel-runs');
      await expect(page.getByTestId('live-chip')).toBeVisible();
      await expectNoHorizontalOverflow(page, `${id} runs`);
      await expectTouchTargets(page, `${id} runs`);
      await expectNoSeriousAxeViolations(page, `${id} runs`);

      // Pane 2: Map
      await page.getByTestId('dispatch-phone-tab-map').click();
      await expectSingleVisiblePane(page, 'dispatch-phone-panel-map');
      await expect(page.getByTestId('dispatch-active-run-map')).toBeVisible();
      await expect(page.getByTestId('live-chip')).toBeVisible();
      await expectNoHorizontalOverflow(page, `${id} map`);
      await expectTouchTargets(page, `${id} map`);
      await expectNoSeriousAxeViolations(page, `${id} map`);

      // Pane 3: Stop
      await page.getByTestId('dispatch-phone-tab-stop').click();
      await expectSingleVisiblePane(page, 'dispatch-phone-panel-stop');
      await expect(page.getByTestId('dispatch-phone-stop-card')).toBeVisible();
      await expect(page.getByTestId('dispatch-phone-all-stops')).toBeVisible();
      await expect(page.getByTestId('dispatch-phone-scanner')).toBeVisible();
      await expect(page.getByTestId('dispatch-phone-insights')).toBeVisible();
      await expect(page.getByTestId('live-chip')).toBeVisible();
      await expectNoHorizontalOverflow(page, `${id} stop`);
      await expectTouchTargets(page, `${id} stop`);
      await expectNoSeriousAxeViolations(page, `${id} stop`);
    });
  }
}

test('dispatch phone 360px EN/AR: header actions and panes stay free of horizontal overflow', async ({
  page,
}) => {
  for (const locale of LOCALES) {
    await openDispatchPhone(page, 360, locale, 'light');
    await expectSingleVisiblePane(page, 'dispatch-phone-panel-runs');
    await expectNoHorizontalOverflow(page, `360 ${locale} runs`);

    await page.getByTestId('dispatch-phone-tab-stop').click();
    await expectSingleVisiblePane(page, 'dispatch-phone-panel-stop');
    await expectNoHorizontalOverflow(page, `360 ${locale} stop`);
  }
});
