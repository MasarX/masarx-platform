'use strict';

function cornerInset(radiusValue, maxX, maxY) {
  const radius = Number.parseFloat(radiusValue) || 0;
  // For a circular corner of radius r, the arc crosses the 45-degree diagonal at r * (1 - 1/sqrt(2)) (~0.293r).
  // Inset slightly past the arc so rounded targets hit the element itself instead of the parent behind the curve.
  const inset = radius > 0 ? Math.ceil(radius * 0.35) + 1 : 1;
  return [Math.min(inset, maxX), Math.min(inset, maxY)];
}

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
    const style = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(element) : null;
    const maxX = Math.max(1, rect.width / 2);
    const maxY = Math.max(1, rect.height / 2);
    const [tlX, tlY] = cornerInset(style && style.borderTopLeftRadius, maxX, maxY);
    const [trX, trY] = cornerInset(style && style.borderTopRightRadius, maxX, maxY);
    const [blX, blY] = cornerInset(style && style.borderBottomLeftRadius, maxX, maxY);
    const [brX, brY] = cornerInset(style && style.borderBottomRightRadius, maxX, maxY);
    const points = [
      [rect.left + tlX, rect.top + tlY],
      [rect.right - trX, rect.top + trY],
      [rect.left + blX, rect.bottom - blY],
      [rect.right - brX, rect.bottom - brY],
      [(rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2],
    ];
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
