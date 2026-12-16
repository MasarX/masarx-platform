'use strict';

// Runs in the page via Playwright page.evaluate, so it must stay self-contained. A route screenshot
// with animations disabled first waits for web fonts and finishes every finite animation, then
// paints the masks. Doing the same before the layout is measured means the mask checks and the
// recorded mask boxes see the layout the screenshot paints, not a mid-animation or fallback-font one.
// Infinite animations are left running: the screenshot cancels them, and a mask box that moves
// when they stop still fails the pixel check.
async function settleLayout() {
  await document.fonts.ready;
  for (const animation of document.getAnimations()) {
    const timing = animation.effect ? animation.effect.getComputedTiming() : null;
    if (timing && Number.isFinite(timing.endTime) && animation.playState !== 'finished') animation.finish();
  }
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

// Grows the viewport height until the expanded layout fits it. A panel capped at a viewport
// height (for example calc(100vh - 6.5rem)) grows with each resize until it shows all its content,
// so one resize is not enough. Returns the settled viewport, or a failure code when the layout
// is wider than the viewport, scrolls, or keeps growing past maxResizes.
async function growToFullLayout({ original, measure, resize, maxResizes = 4 }) {
  let viewport = { width: original.width, height: original.height };
  for (let resizes = 0; ; resizes += 1) {
    const layout = await measure();
    if (layout.width > viewport.width || layout.x !== 0 || layout.y !== 0) return { fault: 'NOT_IN_VIEW' };
    if (resizes > 0 && layout.height <= viewport.height) return { viewport };
    if (resizes === maxResizes) return { fault: 'NOT_IN_VIEW' };
    viewport = { width: original.width, height: Math.max(original.height, Math.ceil(layout.height)) };
    await resize(viewport);
  }
}

module.exports = { growToFullLayout, settleLayout };
