const { findUncoveredMaskFault } = require("../../e2e/utils/mask-coverage.cjs") as {
  findUncoveredMaskFault: (elements: unknown[], fullPage?: boolean) => string | null;
};

// A 390 x 844 viewport whose sticky header covers the top 60 px.
const header = {};
const page = globalThis as unknown as Record<string, unknown>;

function target(top: number, height = 20) {
  const element = {
    getBoundingClientRect: () => ({ left: 16, right: 216, top, bottom: top + height, width: 200, height }),
    contains: (node: unknown) => node === element,
  };
  return element;
}

beforeEach(() => {
  page.window = { innerWidth: 390, innerHeight: 844 };
  page.document = {
    elementFromPoint: jest.fn((_x: number, y: number) => (y < 60 ? header : currentTarget)),
  };
});

afterEach(() => {
  delete page.window;
  delete page.document;
});

// Execute via Function(fn.toString()) to match Playwright locator.evaluateAll serialization so
// any accidental outer-scope helper reference fails immediately in Unit Jest.
const serializedFindUncoveredMaskFault = new Function(
  `return (${findUncoveredMaskFault.toString()});`,
)() as (elements: unknown[], fullPage?: boolean) => string | null;

let currentTarget: unknown;
function check(element: ReturnType<typeof target>, fullPage?: boolean) {
  currentTarget = element;
  return serializedFindUncoveredMaskFault([element], fullPage);
}

test("a target just below a viewport-only capture is not in the image and is no fault", () => {
  expect(check(target(844))).toBeNull();
  expect((page.document as { elementFromPoint: jest.Mock }).elementFromPoint).not.toHaveBeenCalled();
});

test("a target just above a viewport-only capture is no fault", () => {
  expect(check(target(-20))).toBeNull();
});

test("a target crossing the top or side viewport edge fails as MASK_NOT_IN_VIEW", () => {
  expect(check(target(-19))).toBe("MASK_NOT_IN_VIEW");
  const overflowRight = {
    getBoundingClientRect: () => ({ left: 200, right: 420, top: 100, bottom: 120, width: 220, height: 20 }),
    contains: (node: unknown) => node === overflowRight,
  };
  expect(check(overflowRight)).toBe("MASK_NOT_IN_VIEW");
  const overflowLeft = {
    getBoundingClientRect: () => ({ left: -4, right: 196, top: 100, bottom: 120, width: 200, height: 20 }),
    contains: (node: unknown) => node === overflowLeft,
  };
  expect(check(overflowLeft)).toBe("MASK_NOT_IN_VIEW");
});

test("a target crossing the bottom viewport fold probes its visible slice and still catches footer/container cover", () => {
  const bottomFold = target(836, 20);
  const hitMock = (page.document as { elementFromPoint: jest.Mock }).elementFromPoint;
  hitMock.mockImplementation((_x: number, y: number) => (y >= 836 && y < 844 ? bottomFold : header));
  expect(check(bottomFold)).toBeNull();
  expect(hitMock).toHaveBeenCalled();

  // Sticky footer covering bottom 20px of viewport must still fail as MASK_COVERED.
  hitMock.mockImplementation((_x: number, y: number) => (y >= 824 ? header : bottomFold));
  expect(check(bottomFold)).toBe("MASK_COVERED");

  // Rounded card with only its top 4px above the bottom fold stays inside the 12px top corner arcs.
  const roundedSliver = target(840, 40);
  (page.window as Record<string, unknown>).getComputedStyle = () => ({
    borderTopLeftRadius: "12px",
    borderTopRightRadius: "12px",
    borderBottomLeftRadius: "12px",
    borderBottomRightRadius: "12px",
  });
  const insideTopRoundedBox = (x: number, y: number) => {
    if (x < 16 || x > 216 || y < 840 || y >= 844) return false;
    if (x < 28 && y < 852) return Math.hypot(x - 28, y - 852) <= 12;
    if (x > 204 && y < 852) return Math.hypot(x - 204, y - 852) <= 12;
    return true;
  };
  hitMock.mockImplementation((x: number, y: number) => (insideTopRoundedBox(x, y) ? roundedSliver : header));
  expect(check(roundedSliver)).toBeNull();
});

test("a target fully in view and on top passes", () => {
  expect(check(target(100))).toBeNull();
});

test("a target under the sticky header fails as covered", () => {
  expect(check(target(50))).toBe("MASK_COVERED");
});

test("a target with no box fails as not visible", () => {
  expect(check(target(100, 0))).toBe("MASK_NOT_VISIBLE");
  expect(check(target(900, 0))).toBe("MASK_NOT_VISIBLE");
});

test("a full-page check hit-tests every probe point and fails a target off screen", () => {
  const hitMock = (page.document as { elementFromPoint: jest.Mock }).elementFromPoint;
  expect(check(target(843), true)).toBe("MASK_NOT_IN_VIEW");
  hitMock.mockClear();
  expect(check(target(2000), true)).toBe("MASK_NOT_IN_VIEW");
  expect(hitMock).not.toHaveBeenCalled();
  expect(check(target(50), true)).toBe("MASK_COVERED");
  hitMock.mockClear();
  expect(check(target(100), true)).toBeNull();
  expect(hitMock).toHaveBeenCalledTimes(5);
});

test("a rounded target insets corner hit-tests past its border radius", () => {
  const rounded = target(100, 40);
  (page.window as Record<string, unknown>).getComputedStyle = () => ({
    borderTopLeftRadius: "8px",
    borderTopRightRadius: "8px",
    borderBottomLeftRadius: "8px",
    borderBottomRightRadius: "8px",
  });
  // Only return the element when hit-tested at least 4 px inside the 8 px rounded corners.
  (page.document as { elementFromPoint: jest.Mock }).elementFromPoint.mockImplementation((x: number, y: number) => (
    x >= 20 && x <= 212 && y >= 104 && y <= 136 ? rounded : header
  ));
  expect(check(rounded)).toBeNull();
});

test("a rounded-full (9999px) pill scales radii to box height, passes uncovered and catches top-edge cover", () => {
  const pill = {
    getBoundingClientRect: () => ({ left: 16, right: 136, top: 100, bottom: 124, width: 120, height: 24 }),
    contains: (node: unknown) => node === pill,
  };
  (page.window as Record<string, unknown>).getComputedStyle = () => ({
    borderTopLeftRadius: "9999px",
    borderTopRightRadius: "9999px",
    borderBottomLeftRadius: "9999px",
    borderBottomRightRadius: "9999px",
  });
  // Effective radius on 120x24 pill is 12 px -> corner inset 6 px -> probes at x=22..130, y=106..118.
  (page.document as { elementFromPoint: jest.Mock }).elementFromPoint.mockImplementation((x: number, y: number) => (
    x >= 22 && x <= 130 && y >= 106 && y <= 118 ? pill : header
  ));
  expect(check(pill)).toBeNull();

  // Move pill to top=50..74 (center y=62 is below the 60 px sticky header, top probe y=56 is covered).
  const coveredPill = {
    getBoundingClientRect: () => ({ left: 16, right: 136, top: 50, bottom: 74, width: 120, height: 24 }),
    contains: (node: unknown) => node === coveredPill,
  };
  (page.document as { elementFromPoint: jest.Mock }).elementFromPoint.mockImplementation((_x: number, y: number) => (
    y < 60 ? header : coveredPill
  ));
  expect(check(coveredPill)).toBe("MASK_COVERED");
});

test("elliptical/percentage radii and sub-2px targets stay inside the element box", () => {
  const elliptical = {
    getBoundingClientRect: () => ({ left: 10, right: 130, top: 100, bottom: 124, width: 120, height: 24 }),
    contains: (node: unknown) => node === elliptical,
  };
  (page.window as Record<string, unknown>).getComputedStyle = () => ({
    borderTopLeftRadius: "16px 8px",
    borderTopRightRadius: "50%",
    borderBottomLeftRadius: "16px 8px",
    borderBottomRightRadius: "50%",
  });
  (page.document as { elementFromPoint: jest.Mock }).elementFromPoint.mockImplementation((x: number, y: number) => (
    x >= 17 && x <= 108 && y >= 104 && y <= 120 ? elliptical : header
  ));
  expect(check(elliptical)).toBeNull();

  const tiny = {
    getBoundingClientRect: () => ({ left: 20, right: 21, top: 100, bottom: 101, width: 1, height: 1 }),
    contains: (node: unknown) => node === tiny,
  };
  delete (page.window as Record<string, unknown>).getComputedStyle;
  (page.document as { elementFromPoint: jest.Mock }).elementFromPoint.mockImplementation((x: number, y: number) => (
    x >= 20 && x <= 21 && y >= 100 && y <= 101 ? tiny : header
  ));
  expect(check(tiny)).toBeNull();
});
