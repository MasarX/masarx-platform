import {
  aligned,
  boxOf,
  created,
  linedUp,
  moved,
  placed,
  type Item,
} from "../../apps/portal/app/labels/designer/_parts/label-model";

// 4 x 6 inches. The printer (functions/label-renderer) measures up from the bottom left corner.
const page = { w: 288, h: 432 };
const text = (more: Partial<Item> = {}): Item => ({ type: "text", x: 14, y: 400, width: 100, height: 20, ...more });

describe("where label items show", () => {
  it("shows an item stored near the top of the page at the top of the screen", () => {
    expect(boxOf(text(), page)).toEqual({ x: 14, y: 12, w: 100, h: 20 });
  });

  it("places an aligned item by its anchor", () => {
    expect(boxOf(text({ x: 274, align: "right" }), page).x).toBe(174);
    expect(boxOf(text({ x: 144, align: "center" }), page).x).toBe(94);
  });

  it("reads the size of a line as its far end", () => {
    const flat: Item = { type: "line", x: 14, y: 384, width: 274, height: 384 };
    expect(boxOf(flat, page)).toEqual({ x: 14, y: 48, w: 260, h: 0 });
    const upright: Item = { type: "line", x: 79, y: 77, width: 79, height: 141 };
    expect(boxOf(upright, page)).toEqual({ x: 79, y: 291, w: 0, h: 64 });
  });
});

describe("changing label items on screen", () => {
  it("moving down lowers the stored height above the bottom edge", () => {
    expect(moved(text(), 6, 10, page)).toMatchObject({ x: 20, y: 390, width: 100, height: 20 });
  });

  it("moves both ends of a line and keeps it on the page", () => {
    const line: Item = { type: "line", x: 14, y: 384, width: 274, height: 384 };
    expect(moved(line, 100, 10, page)).toMatchObject({ x: 28, y: 374, width: 288, height: 374 });
  });

  it("returns the same item when nothing can move", () => {
    const item = text({ x: 0, y: 412 });
    expect(moved(item, -5, -5, page)).toBe(item);
  });

  it.each([
    text(),
    text({ align: "right", x: 274 }),
    text({ align: "center", x: 144, max_width: 120 }),
    { type: "line", x: 14, y: 384, width: 274, height: 300 } as Item,
    { type: "line", x: 274, y: 300, width: 14, height: 384 } as Item,
    { type: "line", x: 14, y: 300, width: 274, height: 384 } as Item,
  ])("putting an item where it already is changes nothing on screen (%#)", (item) => {
    const box = boxOf(item, page);
    expect(boxOf(placed(item, box, page), page)).toEqual(box);
    if (item.type === "line") expect(placed(item, box, page)).toEqual(item);
  });

  it("changing the alignment leaves the item where it is", () => {
    const item = text();
    const next = aligned(item, "right", page);
    expect(next).toMatchObject({ align: "right", x: 114 });
    expect(boxOf(next, page)).toEqual(boxOf(item, page));
  });

  it("adds an item in the middle and the next one beside it", () => {
    const first = created("rect", {}, page, []);
    expect(boxOf(first, page)).toEqual({ x: 94, y: 186, w: 100, h: 60 });
    expect(boxOf(created("rect", {}, page, [first]), page)).toMatchObject({ x: 102, y: 194 });
    const line = created("line", {}, page, []);
    expect(line).toMatchObject({ x: 44, y: 216, width: 244, height: 216 });
  });

  it("lines up one item with the label, several with each other, and leaves locked items", () => {
    const items = [text(), text({ x: 60, y: 300 }), text({ x: 90, y: 200, locked: true })];
    expect(boxOf(linedUp(items, [0], "right", page)[0]!, page).x).toBe(188);
    const left = linedUp(items, [0, 1, 2], "left", page);
    expect(left.map((item) => item.x)).toEqual([14, 14, 90]);
  });
});
