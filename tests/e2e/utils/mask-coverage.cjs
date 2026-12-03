'use strict';

// Runs in the page. Playwright paints a mask over an element's whole box, even the part a sticky
// header or a scroll container hides, so every target must be fully on screen and on top.
function findUncoveredMaskFault(elements) {
  for (const element of elements) {
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return 'MASK_NOT_VISIBLE';
    if (rect.left < 0 || rect.top < 0 || rect.right > window.innerWidth || rect.bottom > window.innerHeight) {
      return 'MASK_NOT_IN_VIEW';
    }
    const left = rect.left + 1;
    const right = rect.right - 1;
    const top = rect.top + 1;
    const bottom = rect.bottom - 1;
    const points = [[left, top], [right, top], [left, bottom], [right, bottom], [(left + right) / 2, (top + bottom) / 2]];
    for (const [x, y] of points) {
      const hit = document.elementFromPoint(x, y);
      if (!hit || !element.contains(hit)) return 'MASK_COVERED';
    }
  }
  return null;
}

// Throws MASK_NOT_VISIBLE, MASK_NOT_IN_VIEW or MASK_COVERED; no retry, scroll or wider mask.
async function assertMasksUncovered(locator) {
  const fault = await locator.evaluateAll(findUncoveredMaskFault);
  if (fault) throw new Error(fault);
}

module.exports = { assertMasksUncovered, findUncoveredMaskFault };
