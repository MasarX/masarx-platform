'use strict';

// Runs in the page at capture time via Playwright locator.evaluateAll, so this function must
// stay self-contained with no module-scope helper references. Playwright paints a mask over an
// element's whole box, even the part a sticky header or a scroll container hides, so every target
// in the image must stay inside the top/side viewport bounds and remain uncovered across its
// visible slice. A target wholly outside a viewport-only capture is not in the image, so it is no
// fault; a target that continues past the bottom viewport fold has its on-screen slice hit-tested
// so sticky footers and scroll-container clips fail while normal below-the-fold content passes.
// A full-page capture runs with the viewport grown to the whole layout, so every probe point of
// every target must be on screen and is hit-tested; a point off screen fails as MASK_NOT_IN_VIEW.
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
      if (rect.left < 0 || rect.top < 0 || rect.right > width) return 'MASK_NOT_IN_VIEW';
    }
    const clippedBottom = !fullPage && rect.bottom > height;
    const probeBottom = clippedBottom ? height : rect.bottom;
    const probeHeight = probeBottom - rect.top;
    if (clippedBottom && probeHeight < 0.001) continue;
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
    const effTlX = rawTlX * scale;
    const effTlY = rawTlY * scale;
    const effTrX = rawTrX * scale;
    const effTrY = rawTrY * scale;
    const halfW = rect.width / 2;
    const halfH = probeHeight / 2;
    // Along a corner's 45-degree diagonal, the arc crosses at r * (1 - 1/sqrt(2)) (~0.293r).
    // Inset slightly past the arc so rounded corners probe the element itself while staying near edges.
    const insetFor = (r, max) => Math.min(r > 0 ? Math.ceil(r * 0.35) + 1 : 1, max);
    const xInsetAtTopY = (rx, ry, dy) => {
      if (rx <= 0 || ry <= 0 || dy >= ry) return Math.min(1, halfW);
      const normY = (ry - dy) / ry;
      const chord = rx * (1 - Math.sqrt(Math.max(0, 1 - normY * normY)));
      return Math.min(Math.ceil(chord) + 1, halfW);
    };
    const tlY = insetFor(effTlY, halfH);
    const trY = insetFor(effTrY, halfH);
    const tlX = clippedBottom ? xInsetAtTopY(effTlX, effTlY, tlY) : insetFor(effTlX, halfW);
    const trX = clippedBottom ? xInsetAtTopY(effTrX, effTrY, trY) : insetFor(effTrX, halfW);
    const bottomLeftY = clippedBottom ? probeBottom - Math.min(1, halfH) : probeBottom - insetFor(rawBlY * scale, halfH);
    const bottomRightY = clippedBottom ? probeBottom - Math.min(1, halfH) : probeBottom - insetFor(rawBrY * scale, halfH);
    const blX = clippedBottom
      ? xInsetAtTopY(effTlX, effTlY, bottomLeftY - rect.top)
      : insetFor(rawBlX * scale, halfW);
    const brX = clippedBottom
      ? xInsetAtTopY(effTrX, effTrY, bottomRightY - rect.top)
      : insetFor(rawBrX * scale, halfW);
    const points = [
      [rect.left + tlX, rect.top + tlY],
      [rect.right - trX, rect.top + trY],
      [rect.left + blX, bottomLeftY],
      [rect.right - brX, bottomRightY],
      [(rect.left + rect.right) / 2, (rect.top + probeBottom) / 2],
    ];
    for (const [x, y] of points) {
      // elementFromPoint sees only the viewport, so an off-screen point cannot be verified.
      if (fullPage && (x < 0 || y < 0 || x > width || y > height)) return 'MASK_NOT_IN_VIEW';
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
