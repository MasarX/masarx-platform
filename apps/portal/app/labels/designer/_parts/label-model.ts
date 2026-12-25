import type {
  PageConfig,
  TemplateBlock,
} from "../../../../../../packages/ui/src/label-designer/canvas/canvas-types";

/**
 * How a label is stored and how it looks. The printer measures from the bottom left corner of the label,
 * an aligned item is placed by its anchor, and a line keeps its far end in `width` and `height`.
 * A screen measures from the top left. Everything here turns one into the other (see functions/label-renderer).
 */
export type Item = TemplateBlock & {
  min_font_size?: number;
  reserve_bottom?: number;
  section_key?: string;
};
export type Box = { x: number; y: number; w: number; h: number };
export type Size = { w: number; h: number };

const POINTS = 72;
const LEAST = 4;
export const MM = 25.4 / POINTS;
const number = (value: unknown, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;
const above = (value: unknown, fallback: number) =>
  number(value, 0) > 0 ? number(value, 0) : fallback;
const round = (value: number) => Math.round(value * 100) / 100;
const between = (value: number, least: number, most: number) =>
  Math.min(Math.max(value, least), Math.max(least, most));

export const pageSize = (page: Partial<PageConfig>): Size => ({
  w: above(page.width_inch, 4) * POINTS,
  h: above(page.height_inch, 6) * POINTS,
});

const anchor = (item: Item, width: number) =>
  item.type === "line" || item.type === "rect"
    ? 0
    : item.align === "right"
      ? width
      : item.align === "center"
        ? width / 2
        : 0;

/** Where an item shows on screen, from the top left of the label. */
export function boxOf(item: Item, size: Size): Box {
  const x = number(item.x, 0);
  const y = number(item.y, 0);
  if (item.type === "line") {
    const endX = number(item.width, x);
    const endY = number(item.height, y);
    return {
      x: Math.min(x, endX),
      y: size.h - Math.max(y, endY),
      w: Math.abs(endX - x),
      h: Math.abs(endY - y),
    };
  }
  const w = above(item.max_width, above(item.width, item.type === "text" ? 150 : 80));
  const h = above(
    item.height,
    above(item.max_height, item.type === "text" ? number(item.font_size, 12) * 1.2 : 40),
  );
  return { x: x - anchor(item, w), y: size.h - y - h, w, h };
}

/** Moves an item on screen and keeps it on the label. */
export function moved(item: Item, dx: number, dy: number, size: Size): Item {
  const box = boxOf(item, size);
  const right = between(box.x + dx, 0, size.w - box.w) - box.x;
  const down = between(box.y + dy, 0, size.h - box.h) - box.y;
  if (!right && !down) return item;
  const next = {
    ...item,
    x: round(number(item.x, 0) + right),
    y: round(number(item.y, 0) - down),
  };
  if (item.type === "line") {
    next.width = round(number(item.width, item.x) + right);
    next.height = round(number(item.height, item.y) - down);
  }
  return next;
}

/** Gives an item a new place and size on screen. A line keeps its direction. */
export function placed(item: Item, wanted: Box, size: Size): Item {
  const least = item.type === "line" ? 0 : LEAST;
  const w = between(wanted.w, least, size.w);
  const h = between(wanted.h, least, size.h);
  const x = between(wanted.x, 0, size.w - w);
  const y = between(wanted.y, 0, size.h - h);
  if (item.type === "line") {
    const endX = number(item.width, item.x);
    const endY = number(item.height, item.y);
    const top = size.h - y;
    return {
      ...item,
      x: round(item.x <= endX ? x : x + w),
      width: round(item.x <= endX ? x + w : x),
      y: round(item.y >= endY ? top : top - h),
      height: round(item.y >= endY ? top - h : top),
    };
  }
  return {
    ...item,
    x: round(x + anchor(item, w)),
    y: round(size.h - y - h),
    width: round(w),
    height: round(h),
    ...(item.max_width === undefined ? {} : { max_width: round(w) }),
    ...(item.max_height === undefined ? {} : { max_height: round(h) }),
  };
}

/** Changing the alignment changes the anchor, not the place on the label. */
export function aligned(item: Item, align: Item["align"], size: Size): Item {
  const box = boxOf(item, size);
  return { ...item, align, x: round(box.x + anchor({ ...item, align }, box.w)) };
}

export const KINDS = ["text", "barcode", "qr", "line", "rect", "image"] as const;
export type Kind = (typeof KINDS)[number];
const NEW: Record<Kind, { w: number; h: number; item: Partial<Item> & Pick<Item, "type"> }> = {
  text: { w: 150, h: 18, item: { type: "text", font_size: 12, valign: "top" } },
  barcode: { w: 180, h: 56, item: { type: "barcode", barcode_type: "code128", value_path: "barcode_value", fallback: "TRACKING", human_readable: false } },
  qr: { w: 72, h: 72, item: { type: "barcode", barcode_type: "qr", value_path: "barcode_value", fallback: "TRACKING", human_readable: false } },
  line: { w: 200, h: 0, item: { type: "line", stroke_width: 1 } },
  rect: { w: 100, h: 60, item: { type: "rect", stroke_width: 1 } },
  image: { w: 80, h: 40, item: { type: "image" } },
};

/** A new item in the middle of the label, or where it was dropped, a little off any item already there. */
export function created(
  kind: Kind,
  extra: Partial<Item>,
  size: Size,
  items: Item[],
  at?: { x: number; y: number },
): Item {
  const { w, h, item } = NEW[kind];
  const box = {
    x: at ? at.x : (size.w - w) / 2,
    y: at ? at.y : (size.h - h) / 2,
    w: Math.min(w, size.w),
    h,
  };
  const taken = (candidate: Box) =>
    items.some((entry) => {
      const other = boxOf(entry, size);
      return Math.abs(other.x - candidate.x) < 1 && Math.abs(other.y - candidate.y) < 1;
    });
  for (let step = 0; !at && step < 20 && taken(box); step += 1) {
    box.x += 8;
    box.y += 8;
  }
  const base: Item = { x: 0, y: 0, ...item, ...extra };
  if (kind === "line") Object.assign(base, { width: 1, height: 0 });
  return placed(base, box, size);
}

export type Edge = "left" | "center" | "right" | "top" | "middle" | "bottom";

/** Lines items up with each other, or one item with the label. */
export function linedUp(items: Item[], picked: number[], edge: Edge, size: Size): Item[] {
  const boxes = picked.flatMap((index) => (items[index] ? [boxOf(items[index]!, size)] : []));
  if (!boxes.length) return items;
  const frame =
    boxes.length === 1
      ? { left: 0, top: 0, right: size.w, bottom: size.h }
      : {
          left: Math.min(...boxes.map((box) => box.x)),
          top: Math.min(...boxes.map((box) => box.y)),
          right: Math.max(...boxes.map((box) => box.x + box.w)),
          bottom: Math.max(...boxes.map((box) => box.y + box.h)),
        };
  return items.map((item, index) => {
    if (!picked.includes(index) || item.locked) return item;
    const box = boxOf(item, size);
    const dx =
      edge === "left"
        ? frame.left - box.x
        : edge === "right"
          ? frame.right - box.x - box.w
          : edge === "center"
            ? (frame.left + frame.right - box.w) / 2 - box.x
            : 0;
    const dy =
      edge === "top"
        ? frame.top - box.y
        : edge === "bottom"
          ? frame.bottom - box.y - box.h
          : edge === "middle"
            ? (frame.top + frame.bottom - box.h) / 2 - box.y
            : 0;
    return moved(item, dx, dy, size);
  });
}

/** What an item prints: the value for a sample shipment, else its fixed text. */
export function sampleOf(item: Item, examples: Map<string, string>): string {
  const path = item.value_path?.trim();
  return (path && examples.get(path)) || item.fallback?.trim() || "";
}

/** Only bold matters to the printer beyond the font family. */
export const isBold = (font: string | undefined) => /bold/i.test(font ?? "");
export function withBold(font: string | undefined, bold: boolean) {
  if (!font || /^(regular|bold)$/i.test(font)) return bold ? "bold" : "regular";
  if (/^helvetica(-bold)?$/i.test(font)) return bold ? "Helvetica-Bold" : "Helvetica";
  return bold ? "bold" : "regular";
}
