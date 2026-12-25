import { test, expect } from '@playwright/test';
import { openScreen, type Variant } from './core-screens';

// WCAG 2.2 AA 2.5.8: Console V2 .btn--sm meets at least 24 by 24 CSS px at desktop
// and phone widths without changing default .btn (#465, #301).
const MIN_TARGET_PX = 24;

const VIEWPORT_VARIANTS: Variant[] = [
  { id: 'light-en-1440', theme: 'light', locale: 'en', width: 1440, height: 900 },
  { id: 'light-en-390', theme: 'light', locale: 'en', width: 390, height: 844 },
  { id: 'light-ar-390', theme: 'light', locale: 'ar', width: 390, height: 844 },
];

test('target size: .btn--sm meets 24x24px at desktop and phone widths without changing default .btn', async ({
  page,
}) => {
  for (const variant of VIEWPORT_VARIANTS) {
    await openScreen(page, variant, '/');

    const smallButtons = page.locator('.dash-toolbar .btn.btn--sm');
    await expect(smallButtons.first()).toBeVisible();
    const smallBoxes = await smallButtons.evaluateAll((nodes) =>
      nodes.map((node) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return {
          width: rect.width,
          height: rect.height,
          minHeight: style.minHeight,
          minWidth: style.minWidth,
          paddingTop: style.paddingTop,
          paddingBottom: style.paddingBottom,
          fontSize: style.fontSize,
        };
      }),
    );

    expect(smallBoxes.length, `${variant.id} .btn--sm count`).toBeGreaterThan(0);
    for (const box of smallBoxes) {
      expect(box.width, `${variant.id} .btn--sm width`).toBeGreaterThanOrEqual(MIN_TARGET_PX);
      expect(box.height, `${variant.id} .btn--sm height`).toBeGreaterThanOrEqual(MIN_TARGET_PX);
      expect(parseFloat(box.minHeight), `${variant.id} .btn--sm min-height`).toBeGreaterThanOrEqual(MIN_TARGET_PX);
      expect(parseFloat(box.minWidth), `${variant.id} .btn--sm min-width`).toBeGreaterThanOrEqual(MIN_TARGET_PX);
      expect(box.paddingTop, `${variant.id} .btn--sm padding-top`).toBe('3px');
      expect(box.paddingBottom, `${variant.id} .btn--sm padding-bottom`).toBe('3px');
      expect(box.fontSize, `${variant.id} .btn--sm font-size`).toBe('11.5px');
    }

    const defaultButtons = page.locator('.page-header__actions .btn:not(.btn--sm)');
    await expect(defaultButtons.first()).toBeVisible();
    const defaultBoxes = await defaultButtons.evaluateAll((nodes) =>
      nodes.map((node) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return {
          width: rect.width,
          height: rect.height,
          paddingTop: style.paddingTop,
          paddingBottom: style.paddingBottom,
          fontSize: style.fontSize,
        };
      }),
    );

    expect(defaultBoxes.length, `${variant.id} default .btn count`).toBeGreaterThan(0);
    for (const box of defaultBoxes) {
      expect(box.paddingTop, `${variant.id} default .btn padding-top`).toBe('5px');
      expect(box.paddingBottom, `${variant.id} default .btn padding-bottom`).toBe('5px');
      expect(box.fontSize, `${variant.id} default .btn font-size`).toBe('12px');
      expect(box.height, `${variant.id} default .btn height`).toBeGreaterThanOrEqual(MIN_TARGET_PX);
    }
  }
});
