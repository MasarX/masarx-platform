import { focusRingClasses } from "./form-classes";

// A box that scrolls content which may hold no focusable control (JSON, logs, a list whose controls can all be
// disabled) is a named region that takes keyboard focus and shows the shared focus ring, so keyboard users can
// reach and scroll it (WCAG 2.1.1, axe scrollable-region-focusable, #2213). Pass a catalog label.
export function scrollRegionProps(label: string, className: string) {
  return {
    role: "region",
    tabIndex: 0,
    "aria-label": label,
    className: `${className} ${focusRingClasses}`,
  } as const;
}
