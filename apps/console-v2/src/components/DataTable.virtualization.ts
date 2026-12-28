const OVERSCAN = 8;
const SCROLL_STEP = 4;

export interface VirtualTableWindow {
  start: number;
  end: number;
  padTop: number;
  padBottom: number;
}

/** Calculate a bounded row window for a fixed-height table. */
export function getVirtualTableWindow(
  totalRows: number,
  windowStart: number,
  viewportHeight: number,
  rowHeight: number,
): VirtualTableWindow {
  if (totalRows <= 0 || rowHeight <= 0) return { start: 0, end: 0, padTop: 0, padBottom: 0 };
  const visibleCount = Math.ceil(Math.max(0, viewportHeight) / rowHeight) + 2 * OVERSCAN + SCROLL_STEP;
  const start = Math.min(Math.max(0, windowStart), Math.max(0, totalRows - visibleCount));
  const end = Math.min(totalRows, start + visibleCount);
  return {
    start,
    end,
    padTop: start * rowHeight,
    padBottom: (totalRows - end) * rowHeight,
  };
}
