// dashboard-layout.ts: fits the widgets of a view into full rows.
//
// A widget keeps the size the person chose. When a row of the 12-column grid
// would leave a hole at its end, the widgets in that row share the spare columns
// in proportion to their size, so a view never shows a gap.

export type WidgetSize = 's' | 'm' | 'l' | 'xl';

const COLUMNS = 12;
/** Columns per size on a wide screen, and on a narrow one (tablets, small windows). */
const WIDE: Record<WidgetSize, number> = { s: 3, m: 4, l: 6, xl: 12 };
const NARROW: Record<WidgetSize, number> = { s: 6, m: 6, l: 12, xl: 12 };

function fillRow(row: number[]): number[] {
  const used = row.reduce((sum, span) => sum + span, 0);
  const spare = COLUMNS - used;
  let given = 0;
  return row.map((span, index) => {
    const share = index === row.length - 1 ? spare - given : Math.round((spare * span) / used);
    given += share;
    return span + share;
  });
}

function pack(spans: number[]): number[] {
  const out: number[] = [];
  let row: number[] = [];
  let used = 0;
  for (const span of spans) {
    if (used + span > COLUMNS) {
      out.push(...fillRow(row));
      row = [];
      used = 0;
    }
    row.push(span);
    used += span;
  }
  if (row.length > 0) out.push(...fillRow(row));
  return out;
}

/** Column spans for each widget, in order. Every row adds up to 12. */
export function widgetSpans(sizes: Array<WidgetSize | undefined>): Array<{ wide: number; narrow: number }> {
  const known = sizes.map((size) => (size && size in WIDE ? size : 'm'));
  const wide = pack(known.map((size) => WIDE[size]));
  const narrow = pack(known.map((size) => NARROW[size]));
  return known.map((_, index) => ({ wide: wide[index]!, narrow: narrow[index]! }));
}
