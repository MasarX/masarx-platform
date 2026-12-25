// Places the steps of a template on the canvas. The main steps wrap to the
// width that is available and read row by row; error and manual steps sit in
// the rows below, under the step that leads to them. Lines run in the gaps
// between cards, so they never cross one.

export interface FlowStep {
  id: string;
  error_path?: string;
  manual_path?: string;
}

export interface FlowSize {
  nodeW: number;
  nodeH: number;
  colGap: number;
  rowGap: number;
}

export interface FlowPoint {
  x: number;
  y: number;
}

export type FlowEdgeKind = 'main' | 'error' | 'manual';

export interface FlowEdge {
  id: string;
  kind: FlowEdgeKind;
  points: FlowPoint[];
  label: FlowPoint;
}

export interface FlowLayout {
  columns: number;
  positions: Record<string, FlowPoint>;
  edges: FlowEdge[];
  width: number;
  height: number;
}

export const FLOW_PADDING = 24;
/** Branch lines use this much space after the last column. */
const EDGE_GUTTER = 0.65;

export const FLOW_ZOOM_MIN = 0.5;
export const FLOW_ZOOM_MAX = 1.5;
const FLOW_ZOOM_STEP = 0.1;

export function stepZoom(zoom: number, direction: 1 | -1): number {
  const next = Math.round((zoom + direction * FLOW_ZOOM_STEP) * 10) / 10;
  return Math.min(FLOW_ZOOM_MAX, Math.max(FLOW_ZOOM_MIN, next));
}

export function flowColumns(availableWidth: number, size: FlowSize): number {
  const usable = availableWidth - 2 * FLOW_PADDING - size.colGap * EDGE_GUTTER + size.colGap;
  return Math.max(1, Math.floor(usable / (size.nodeW + size.colGap)));
}

/**
 * @param main steps of the main flow, in order
 * @param branches error, manual and unplaced steps, in order
 */
export function layoutFlow(
  main: FlowStep[],
  branches: FlowStep[],
  availableWidth: number,
  size: FlowSize,
  rtl = false,
): FlowLayout {
  const columns = flowColumns(availableWidth, size);
  const { nodeW, nodeH, colGap, rowGap } = size;
  const cells = new Map<string, { col: number; row: number }>();
  main.forEach((step, i) => cells.set(step.id, { col: i % columns, row: Math.floor(i / columns) }));

  const taken = new Set<string>();
  const mainRows = Math.ceil(main.length / columns);
  for (const step of branches) {
    const parent = [...main, ...branches].find((p) => p.error_path === step.id || p.manual_path === step.id);
    const wanted = (parent && cells.get(parent.id)?.col) ?? 0;
    let row = mainRows;
    let col = wanted;
    while (taken.has(`${col}:${row}`)) {
      const free = Array.from({ length: columns }, (_, c) => c).find((c) => !taken.has(`${c}:${row}`));
      if (free === undefined) row += 1;
      else col = free;
    }
    taken.add(`${col}:${row}`);
    cells.set(step.id, { col, row });
  }

  const all = [...cells.values()];
  const usedCols = Math.max(1, ...all.map((cell) => cell.col + 1));
  const rows = Math.max(1, ...all.map((cell) => cell.row + 1));
  const width = 2 * FLOW_PADDING + usedCols * nodeW + (usedCols - 1) * colGap + colGap * EDGE_GUTTER;
  const height = 2 * FLOW_PADDING + rows * nodeH + (rows - 1) * rowGap;
  const left = (col: number) => FLOW_PADDING + col * (nodeW + colGap);
  const top = (row: number) => FLOW_PADDING + row * (nodeH + rowGap);

  const edges: FlowEdge[] = [];
  const add = (kind: FlowEdgeKind, fromId: string, toId: string | undefined) => {
    const from = cells.get(fromId);
    const to = toId ? cells.get(toId) : undefined;
    if (!from || !to) return;
    const id = `${fromId}-${toId}-${kind}`;
    const centre = left(to.col) + nodeW / 2;
    if (kind === 'main') {
      const y = top(from.row) + nodeH / 2;
      if (from.row === to.row) {
        const points = [
          { x: left(from.col) + nodeW, y },
          { x: left(to.col), y },
        ];
        edges.push({ id, kind, points, label: points[0]! });
        return;
      }
      const start = left(from.col) + nodeW / 2;
      const lane = top(to.row) - rowGap * 0.6;
      const points = [
        { x: start, y: top(from.row) + nodeH },
        { x: start, y: lane },
        { x: centre, y: lane },
        { x: centre, y: top(to.row) },
      ];
      edges.push({ id, kind, points, label: points[1]! });
      return;
    }
    // Error and manual lines leave at different heights and use their own track in the gap.
    const isError = kind === 'error';
    const x = left(from.col) + nodeW + colGap * (isError ? 0.35 : EDGE_GUTTER);
    const y = top(from.row) + nodeH * (isError ? 0.7 : 0.85);
    const lane = top(to.row) - rowGap * 0.35;
    const points = [
      { x: left(from.col) + nodeW, y },
      { x, y },
      { x, y: lane },
      { x: centre, y: lane },
      { x: centre, y: top(to.row) },
    ];
    edges.push({ id, kind, points, label: { x: centre + (isError ? 30 : -30), y: lane } });
  };

  main.forEach((step, i) => {
    const next = main[i + 1];
    if (next) add('main', step.id, next.id);
    add('error', step.id, step.error_path);
    add('manual', step.id, step.manual_path);
  });

  const flip = (x: number, w = 0) => (rtl ? width - x - w : x);
  const positions: Record<string, FlowPoint> = {};
  for (const [id, cell] of cells) positions[id] = { x: flip(left(cell.col), nodeW), y: top(cell.row) };
  for (const edge of edges) {
    edge.points = edge.points.map((point) => ({ x: flip(point.x), y: point.y }));
    edge.label = { x: flip(edge.label.x), y: edge.label.y };
  }
  return { columns, positions, edges, width, height };
}

/** The largest zoom, up to 100%, at which the whole flow fits the canvas. */
export function fitZoom(
  main: FlowStep[],
  branches: FlowStep[],
  available: { width: number; height: number },
  size: FlowSize,
): number {
  let zoom = 1;
  while (zoom > FLOW_ZOOM_MIN) {
    const flow = layoutFlow(main, branches, available.width / zoom, size);
    if (flow.height * zoom <= available.height && flow.width * zoom <= available.width) break;
    zoom = stepZoom(zoom, -1);
  }
  return zoom;
}
