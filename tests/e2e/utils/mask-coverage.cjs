'use strict';

// Runs in the page at capture time via Playwright locator.evaluateAll, so this function must
// stay self-contained with no module-scope helper references. Playwright paints a mask over an
// element's whole box, even the part a sticky header or a scroll container hides, so every target
// in the image must be fully on screen and on top. A target wholly outside a viewport-only capture
// is not in the image, so it is no fault; a full-page capture treats every target as in view.
function findUncoveredMaskFault(elements, fullPage = false) {
  const width = window.innerWidth;
  const height = window.innerHeight;
  const parseRadius = (raw, size) => {
    if (!raw) return 0;
    const text = String(raw).trim();
    const num = Number.parseFloat(text);
    if (!Number.isFinite(num) || num <= 0) return 0;
    return text.endsWith('%') ? (num / 100) * size : num;
  };
  const parseCorner = (raw, boxWidth, boxHeight) => {
    const parts = typeof raw === 'string' ? raw.trim().split(/\s+/) : [];
    return [
      parseRadius(parts[0], boxWidth),
      parseRadius(parts[1] || parts[0], boxHeight),
    ];
  };
  for (const element of elements) {
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return 'MASK_NOT_VISIBLE';
    if (!fullPage) {
      if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= width || rect.top >= height) continue;
      if (rect.left < 0 || rect.top < 0 || rect.right > width || rect.bottom > height) return 'MASK_NOT_IN_VIEW';
    }
    const style = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(element) : null;
    const [rawTlX, rawTlY] = parseCorner(style && style.borderTopLeftRadius, rect.width, rect.height);
    const [rawTrX, rawTrY] = parseCorner(style && style.borderTopRightRadius, rect.width, rect.height);
    const [rawBlX, rawBlY] = parseCorner(style && style.borderBottomLeftRadius, rect.width, rect.height);
    const [rawBrX, rawBrY] = parseCorner(style && style.borderBottomRightRadius, rect.width, rect.height);
    // CSS Backgrounds & Borders Level 3 section 5.5 overlapping-curve scaling: turns pill values
    // like 9999px into half the shorter side instead of collapsing all corners onto the center.
    const scale = Math.min(
      1,
      rawTlX + rawTrX > 0 ? rect.width / (rawTlX + rawTrX) : 1,
      rawBlX + rawBrX > 0 ? rect.width / (rawBlX + rawBrX) : 1,
      rawTlY + rawBlY > 0 ? rect.height / (rawTlY + rawBlY) : 1,
      rawTrY + rawBrY > 0 ? rect.height / (rawTrY + rawBrY) : 1,
    );
    const halfW = rect.width / 2;
    const halfH = rect.height / 2;
    // Along a corner's 45-degree diagonal, the arc crosses at r * (1 - 1/sqrt(2)) (~0.293r).
    // Inset slightly past the arc so rounded corners probe the element itself while staying near edges.
    const insetFor = (r, max) => Math.min(r > 0 ? Math.ceil(r * 0.35) + 1 : 1, max);
    const tlX = insetFor(rawTlX * scale, halfW);
    const tlY = insetFor(rawTlY * scale, halfH);
    const trX = insetFor(rawTrX * scale, halfW);
    const trY = insetFor(rawTrY * scale, halfH);
    const blX = insetFor(rawBlX * scale, halfW);
    const blY = insetFor(rawBlY * scale, halfH);
    const brX = insetFor(rawBrX * scale, halfW);
    const brY = insetFor(rawBrY * scale, halfH);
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
