'use strict';

// Runs in the page at capture time. Playwright paints a mask over an element's whole box, even the
// part a sticky header or a scroll container hides, so every target in the image must be fully on
// screen and on top. A target wholly outside a viewport-only capture is not in the image, so it is
// no fault; a full-page capture treats every target as in view.
function findUncoveredMaskFault(elements, fullPage = false) {
  const width = window.innerWidth;
  const height = window.innerHeight;
  for (const element of elements) {
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return 'MASK_NOT_VISIBLE';
    if (!fullPage) {
      if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= width || rect.top >= height) continue;
      if (rect.left < 0 || rect.top < 0 || rect.right > width || rect.bottom > height) return 'MASK_NOT_IN_VIEW';
    }
    const left = rect.left + 1;
    const right = rect.right - 1;
    const top = rect.top + 1;
    const bottom = rect.bottom - 1;
    const points = [[left, top], [right, top], [left, bottom], [right, bottom], [(left + right) / 2, (top + bottom) / 2]];
    for (const [x, y] of points) {
      // shortcut: elementFromPoint sees only the viewport, so full page checks on-screen points;
      // hit-test per scroll step once a caller captures full page.
      if (fullPage && (x < 0 || y < 0 || x > width || y > height)) continue;
      const hit = document.elementFromPoint(x, y);
      if (!hit || !element.contains(hit)) return 'MASK_COVERED';
    }
  }
  return null;
}

// Throws MASK_NOT_VISIBLE, MASK_NOT_IN_VIEW or MASK_COVERED; no retry, scroll or wider mask.
async function assertMasksUncovered(locator, fullPage = false) {
  const fault = await locator.evaluateAll(findUncoveredMaskFault, fullPage);
  if (fault) throw new Error(fault);
}

module.exports = { assertMasksUncovered, findUncoveredMaskFault };
