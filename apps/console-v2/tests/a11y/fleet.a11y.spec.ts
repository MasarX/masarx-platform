import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { focusWithTab } from '../../../../tests/e2e/utils/evidence';
import { openScreen, VARIANTS } from './core-screens';

const record = JSON.parse(
  readFileSync(new URL('../../../../docs/product/ux/wcag22-conformance.json', import.meta.url), 'utf8'),
).screens['console-fleet'];
const routes: string[] = record.routes;
const tags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const evidenceDir = process.env.A11Y_EVIDENCE_DIR || join('test-results', 'a11y-evidence');

test.describe.configure({ mode: 'parallel' });

test('Fleet record covers every Fleet route', () => {
  const files = readdirSync(new URL('../../src/routes/operate/fleet/', import.meta.url));
  const paths = files.filter((f) => f.endsWith('.tsx')).map((f) => '/operate/fleet/' + f.slice(0, -4));
  expect([...routes].sort()).toEqual(paths.sort());
});

// Exercise the table's keyboard path without opening a mutation form or sending a command.
async function checkKeyboard(page: Page) {
  await page.keyboard.press('Tab');
  await expect(page.locator('a[href="#main"]')).toBeFocused();
  await page.keyboard.press('Enter');
  const main = page.getByRole('main');
  await expect(main).toBeFocused();
  const scrollArea = main.locator('.dt');
  expect(await focusWithTab(page, scrollArea), 'Tab reaches the scrollable table from main').toBe(true);
  await page.keyboard.press('Tab');
  const selectAll = main.locator('thead').getByRole('checkbox');
  await expect(selectAll).toBeFocused();
  await expect(selectAll).toHaveAccessibleName(/\S/);
  await page.keyboard.press('Tab');
  const row = main.locator('tbody tr').first();
  await expect(row).toBeFocused();
  await expect(row).toHaveAccessibleName(/\S/);
  await expect(row).not.toHaveCSS('box-shadow', 'none');
  const exposed = await row.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const x = (Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2;
    const y = (Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2;
    return el.contains(document.elementFromPoint(x, y));
  });
  expect(exposed, 'first row focus is visible below sticky content').toBe(true);
  await page.keyboard.press('Enter');
  const drawer = page.getByRole('dialog');
  await expect(drawer).toHaveAccessibleName(/\S/);
  await expect(drawer.getByRole('tablist')).toHaveAccessibleName(/\S/);
  await expect(drawer.getByRole('tab', { selected: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
}

async function checkReflow(page: Page) {
  await page.setViewportSize({ width: 320, height: 800 });
  const strip = page.locator('main .kpi-strip');
  await expect(strip).toBeVisible();
  const layout = () =>
    strip.evaluate((grid) => {
      const cards = [...grid.children];
      const bounds = grid.getBoundingClientRect();
      return {
        pageWidth: document.documentElement.scrollWidth,
        cards: cards.length,
        stacked: cards.every((card) => Math.abs(card.getBoundingClientRect().width - bounds.width) <= 1),
        overflowing: cards.flatMap((card, i) => (card.scrollWidth > card.clientWidth + 1 ? [i] : [])),
      };
    });
  const before = await layout();
  await page.addStyleTag({
    content: `
    * { line-height: 1.5 !important; letter-spacing: 0.12em !important; word-spacing: 0.16em !important; }
    p { margin-bottom: 2em !important; }
  `,
  });
  const spaced = await layout();
  for (const facts of [before, spaced]) {
    expect.soft(facts.pageWidth).toBeLessThanOrEqual(320);
    expect.soft(facts.cards).toBeGreaterThan(1);
    expect.soft(facts.stacked).toBe(true);
    expect.soft(facts.overflowing).toEqual([]);
  }
  return { before, spaced };
}

for (const route of routes) {
  for (const variant of VARIANTS) {
    test(`Fleet WCAG 2.2 AA ${variant.id} ${route}`, async ({ page }) => {
      await openScreen(page, variant, route);
      await expect(page).toHaveURL((url) => url.pathname === route);
      await expect(page.locator('html')).toHaveAttribute('dir', variant.locale === 'ar' ? 'rtl' : 'ltr');
      await expect(page.getByRole('main').getByRole('heading', { level: 1 })).toHaveAccessibleName(/\S/);
      await expect(page.locator('main .dt__table tbody tr').first()).toBeVisible();

      const results = await new AxeBuilder({ page }).withTags(tags).analyze();
      const evidence = {
        route,
        variant,
        tags,
        axeVersion: results.testEngine.version,
        timestamp: results.timestamp,
        passes: results.passes.map(({ id }) => id),
        incomplete: results.incomplete.map(({ id, nodes }) => ({ id, count: nodes.length })),
        violations: results.violations.map(({ id, impact, nodes }) => ({
          id,
          impact,
          targets: nodes.map((node) => node.target),
        })),
      };
      mkdirSync(evidenceDir, { recursive: true });
      const file = join(evidenceDir, `fleet--${route.split('/').pop()}--${variant.id}.json`);
      writeFileSync(file, JSON.stringify(evidence, null, 2));
      expect.soft(evidence.violations).toEqual([]);
      await test.step('Keyboard, row focus and detail drawer', () => checkKeyboard(page));
      if (variant.theme === 'light' && variant.width === 1440) {
        const reflow = await test.step('320px summary cards and text spacing', () => checkReflow(page));
        writeFileSync(file, JSON.stringify({ ...evidence, reflow }, null, 2));
      }
    });
  }
}
