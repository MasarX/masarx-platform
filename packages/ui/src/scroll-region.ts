import { focusRingClasses } from "./form-classes";
import { createUiTranslator } from "./i18n";

// A box that scrolls content which may hold no focusable control (JSON, logs, a list whose controls can all be
// disabled) is a named region that takes keyboard focus and shows the shared focus ring, so keyboard users can
// reach and scroll it (WCAG 2.1.1, axe scrollable-region-focusable, #2213). Pass a catalog label.
// A box repeated once per row passes that row's visible label as `row`: it becomes a group, not a landmark, and its
// name adds the row label, so rows never share one landmark name (axe landmark-unique).
export function scrollRegionProps(label: string, className: string, row?: string) {
  const repeated = row !== undefined;
  return {
    role: repeated ? "group" : "region",
    tabIndex: 0,
    "aria-label": repeated ? createUiTranslator("ui.scrollRegion")("rowName", { label, row }) : label,
    className: `${className} ${focusRingClasses}`,
  } as const;
}

// The row label for repeated rows that show no unique text of their own: the row's position in its list.
export function scrollRowPosition(position: number, total: number) {
  return createUiTranslator("ui.scrollRegion")("rowPosition", { position, total });
}
