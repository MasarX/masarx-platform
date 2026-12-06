'use strict';

const { test, expect } = require('@playwright/test');
const { assertMasksUncovered } = require('../e2e/utils/mask-coverage.cjs');

const shell = body => `<!doctype html><html><body style="margin:0">
  <header style="position:sticky;top:0;height:60px;background:#fff;z-index:1">App</header>${body}</body></html>`;

test.describe('capture masks must be fully visible and uncovered', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('a mask fully on screen passes', async ({ page }) => {
    await page.setContent(shell('<p id="m" style="margin:0;height:20px"><span>sender@example.invalid</span></p>'));
    await assertMasksUncovered(page.locator('#m'));
  });

  test('a rounded mask fully on screen passes without false-positive corner cover', async ({ page }) => {
    await page.setContent(shell('<div id="m" style="margin:12px;height:60px;border-radius:8px;background:#eef">sender@example.invalid</div>'));
    await assertMasksUncovered(page.locator('#m'));
  });

  test('a rounded-full pill passes uncovered and fails when its top edge sits under the sticky header', async ({ page }) => {
    await page.setContent(shell('<div id="m" style="margin:12px;width:120px;height:24px;border-radius:9999px;background:#eef">REF-123</div><div style="height:3000px"></div>'));
    await assertMasksUncovered(page.locator('#m'));
    await page.evaluate(() => window.scrollTo(0, 22));
    await expect(assertMasksUncovered(page.locator('#m'))).rejects.toThrow('MASK_COVERED');
  });

  test('a mask scrolled under the sticky header fails', async ({ page }) => {
    await page.setContent(shell('<p id="m" style="margin:0;height:20px">id</p><div style="height:3000px"></div>'));
    await page.evaluate(() => window.scrollTo(0, 50));
    await expect(assertMasksUncovered(page.locator('#m'))).rejects.toThrow('MASK_COVERED');
  });

  test('a mask clipped by its scroll container fails', async ({ page }) => {
    await page.setContent(shell(`<div style="height:100px;overflow:auto">
      <div style="height:90px"></div><p id="m" style="margin:0;height:20px">id</p></div>`));
    await expect(assertMasksUncovered(page.locator('#m'))).rejects.toThrow('MASK_COVERED');
  });

  test('a mask wholly below a viewport-only capture is not in the image and passes', async ({ page }) => {
    await page.setContent(shell('<div style="height:2000px"></div><p id="m" style="margin:0;height:20px">id</p>'));
    await assertMasksUncovered(page.locator('#m'));
  });

  test('a mask partly below the bottom viewport fold passes when uncovered and fails if a sticky footer covers it', async ({ page }) => {
    await page.setContent(shell('<div style="height:774px"></div><p id="m" style="margin:0;height:20px">id</p>'));
    await assertMasksUncovered(page.locator('#m'));

    await page.setContent(shell(
      '<div style="height:774px"></div><p id="m" style="margin:0;height:20px">id</p>'
      + '<footer style="position:fixed;bottom:0;left:0;right:0;height:40px;background:#fff;z-index:2">Bar</footer>',
    ));
    await expect(assertMasksUncovered(page.locator('#m'))).rejects.toThrow('MASK_COVERED');
  });

  test('a mask overflowing horizontally or partly above the viewport fails', async ({ page }) => {
    await page.setContent(shell('<p id="m" style="margin:0;width:420px;height:20px">id</p>'));
    await expect(assertMasksUncovered(page.locator('#m'))).rejects.toThrow('MASK_NOT_IN_VIEW');

    await page.setContent('<!doctype html><html><body style="margin:0"><p id="m" style="margin:0;height:20px">id</p><div style="height:2000px"></div></body></html>');
    await page.evaluate(() => window.scrollTo(0, 10));
    await expect(assertMasksUncovered(page.locator('#m'))).rejects.toThrow('MASK_NOT_IN_VIEW');
  });

  test('a hidden mask fails', async ({ page }) => {
    await page.setContent(shell('<p id="m" style="display:none">id</p>'));
    await expect(assertMasksUncovered(page.locator('#m'))).rejects.toThrow('MASK_NOT_VISIBLE');
  });
});
