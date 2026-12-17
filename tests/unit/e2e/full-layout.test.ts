const { growToFullLayout, settleLayout } = require("../../e2e/utils/full-layout.cjs") as {
  growToFullLayout: (options: {
    original: { width: number; height: number };
    measure: () => Promise<{ width: number; height: number; x: number; y: number }>;
    resize: (viewport: { width: number; height: number }) => Promise<void>;
    maxResizes?: number;
  }) => Promise<{ viewport?: { width: number; height: number }; fault?: string }>;
  settleLayout: () => Promise<void>;
};

const original = { width: 1440, height: 900 };

// A synthetic Console page: fixed content plus a panel capped at 100vh - 104px that scrolls
// until the viewport is tall enough to show all of its content.
function page({ content, panel = 0, extraWidth = 0, minVh = 0 }: {
  content: number; panel?: number; extraWidth?: number; minVh?: number;
}) {
  let viewport = { ...original };
  const resize = jest.fn(async (size: { width: number; height: number }) => { viewport = size; });
  const measure = async () => {
    const shown = Math.min(panel, viewport.height - 104);
    const height = Math.max(viewport.height, content + shown, minVh * viewport.height);
    return { width: viewport.width + extraWidth, height, x: 0, y: 0 };
  };
  return { resize, measure };
}

test("a page that fits after one resize keeps the single resize", async () => {
  const { resize, measure } = page({ content: 1929 });
  await expect(growToFullLayout({ original, measure, resize })).resolves.toEqual({
    viewport: { width: 1440, height: 1929 },
  });
  expect(resize).toHaveBeenCalledTimes(1);
});

test("a short page still resizes once and keeps the original viewport", async () => {
  const { resize, measure } = page({ content: 600 });
  await expect(growToFullLayout({ original, measure, resize })).resolves.toEqual({ viewport: original });
  expect(resize).toHaveBeenCalledTimes(1);
});

test("a viewport-capped panel is grown until all of its content is on screen", async () => {
  // Before: 600 + (900 - 104) = 1396. The panel needs 1000px, so the layout settles at 1600.
  const { resize, measure } = page({ content: 600, panel: 1000 });
  await expect(growToFullLayout({ original, measure, resize })).resolves.toEqual({
    viewport: { width: 1440, height: 1600 },
  });
  expect(resize.mock.calls.map(([size]) => size.height)).toEqual([1396, 1600]);
});

test("a layout that keeps growing with the viewport fails as not in view", async () => {
  // A min-height of 110vh is always taller than the viewport it is measured in.
  const { resize, measure } = page({ content: 600, minVh: 1.1 });
  await expect(growToFullLayout({ original, measure, resize, maxResizes: 4 })).resolves.toEqual({
    fault: "NOT_IN_VIEW",
  });
  expect(resize).toHaveBeenCalledTimes(4);
});

test("a layout wider than the viewport fails before any resize", async () => {
  const { resize, measure } = page({ content: 1200, extraWidth: 1 });
  await expect(growToFullLayout({ original, measure, resize })).resolves.toEqual({ fault: "NOT_IN_VIEW" });
  expect(resize).not.toHaveBeenCalled();
});

test("a scrolled document fails as not in view", async () => {
  const resize = jest.fn(async () => undefined);
  const measure = async () => ({ width: 1440, height: 1200, x: 0, y: 8 });
  await expect(growToFullLayout({ original, measure, resize })).resolves.toEqual({ fault: "NOT_IN_VIEW" });
  expect(resize).not.toHaveBeenCalled();
});

describe("settleLayout", () => {
  const scope = globalThis as unknown as Record<string, unknown>;
  afterEach(() => {
    delete scope.document;
    delete scope.requestAnimationFrame;
  });

  test("waits for fonts and finishes only finite running animations, like the screenshot", async () => {
    const order: string[] = [];
    const animation = (endTime: number, playState = "running") => ({
      playState,
      effect: { getComputedTiming: () => ({ endTime }) },
      finish: jest.fn(() => order.push("finish")),
    });
    const entry = animation(240);
    const infinite = animation(Infinity);
    const done = animation(240, "finished");
    const detached = { playState: "running", effect: null, finish: jest.fn() };
    scope.document = {
      fonts: { ready: Promise.resolve().then(() => order.push("fonts")) },
      getAnimations: () => [entry, infinite, done, detached],
    };
    scope.requestAnimationFrame = (callback: () => void) => { order.push("frame"); callback(); };

    // Run the serialized function, as page.evaluate does, so an outer-scope reference fails here.
    await new Function(`return (${settleLayout.toString()})()`)();
    expect(order).toEqual(["fonts", "finish", "frame", "frame"]);
    expect(entry.finish).toHaveBeenCalledTimes(1);
    expect(infinite.finish).not.toHaveBeenCalled();
    expect(done.finish).not.toHaveBeenCalled();
    expect(detached.finish).not.toHaveBeenCalled();
  });
});
