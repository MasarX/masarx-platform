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

let currentTarget: unknown;
function check(element: ReturnType<typeof target>, fullPage?: boolean) {
  currentTarget = element;
  return findUncoveredMaskFault([element], fullPage);
}

test("a target just below a viewport-only capture is not in the image and is no fault", () => {
  expect(check(target(844))).toBeNull();
  expect((page.document as { elementFromPoint: jest.Mock }).elementFromPoint).not.toHaveBeenCalled();
});

test("a target just above a viewport-only capture is no fault", () => {
  expect(check(target(-20))).toBeNull();
});

test("a target 1 px inside the viewport edge is partly in view and fails", () => {
  expect(check(target(843))).toBe("MASK_NOT_IN_VIEW");
  expect(check(target(-19))).toBe("MASK_NOT_IN_VIEW");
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

test("a full-page capture treats every target as in view", () => {
  expect(check(target(843), true)).toBeNull();
  expect(check(target(2000), true)).toBeNull();
  expect(check(target(50), true)).toBe("MASK_COVERED");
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
