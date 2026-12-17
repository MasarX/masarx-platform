import { useLayoutEffect, useState } from 'react';

// Match SVG units to CSS pixels, including when a sidebar resizes the plot.
export function useMapSize(initialHeight: number) {
  const [svg, setSvg] = useState<SVGSVGElement | null>(null);
  const [size, setSize] = useState({ width: 1000, height: initialHeight });
  useLayoutEffect(() => {
    if (!svg) return;
    const measure = () => {
      const { width, height } = svg.getBoundingClientRect();
      if (width && height) setSize({ width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(svg);
    return () => observer.disconnect();
  }, [svg]);
  return { svg, setSvg, ...size };
}

interface Position {
  x: number;
  y: number;
}

interface Box extends Position {
  width: number;
  height: number;
}

// Place high-priority markers first. Nearby labels can move one row or column
// at a time, but never across the map to an unrelated location.
export function mapLayout(width: number, height: number) {
  const occupied: Box[] = [];
  function reserve(point: Position, w: number, h: number) {
    occupied.push({ x: point.x, y: point.y, width: w, height: h });
  }
  function place(point: Position, w: number, h: number) {
    if (w > width || h > height) return null;
    const cx = Math.max(w / 2, Math.min(width - w / 2, point.x));
    const cy = Math.max(h / 2, Math.min(height - h / 2, point.y));
    let best: Position | null = null;
    let distance = Infinity;
    const offsets = [0, 1, -1, 2, -2];
    for (const row of offsets) {
      for (const column of offsets) {
        // A long district name should not travel its entire width.
        const x = cx + column * Math.min(w, 32);
        const y = cy + row * h;
        if (x < w / 2 || x > width - w / 2 || y < h / 2 || y > height - h / 2) continue;
        const offset = Math.hypot(x - point.x, y - point.y);
        if (offset >= distance) continue;
        if (
          occupied.some(
            (b) => Math.abs(x - b.x) < (w + b.width) / 2 && Math.abs(y - b.y) < (h + b.height) / 2,
          )
        )
          continue;
        best = { x, y };
        distance = offset;
      }
    }
    if (best) reserve(best, w, h);
    return best;
  }
  return { reserve, place };
}
