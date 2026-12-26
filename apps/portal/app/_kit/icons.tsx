import * as React from "react";
import { cn } from "../../../../packages/ui/src/utils";

/** Line icons for Portal screens, drawn on a 24 grid. Always pair one with words or an aria-label on its control. */
const PATHS = {
  home: "M3 12l9-9 9 9M5 10v10h14V10",
  truck: "M1 3h15v13H1zM16 8h4l3 3v5h-7zM5.5 21a2.5 2.5 0 100-5 2.5 2.5 0 000 5zM18.5 21a2.5 2.5 0 100-5 2.5 2.5 0 000 5z",
  map: "M9 3l-6 3v15l6-3 6 3 6-3V3l-6 3-6-3zM9 3v15M15 6v15",
  users: "M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2M9 11a4 4 0 100-8 4 4 0 000 8zM23 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75",
  message: "M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z",
  tag: "M20.59 13.41l-7.17 7.17a2 2 0 01-2.83 0L2 12V2h10l8.59 8.59a2 2 0 010 2.82zM7 7h.01",
  wallet: "M20 7H5a2 2 0 010-4h13v4M3 5v14a2 2 0 002 2h15V7M16 14h.01",
  workflow: "M3 4h6v5H3zM15 15h6v5h-6zM6 9v5a3 3 0 003 3h6",
  plug: "M9 2v6M15 2v6M6 8h12v3a6 6 0 01-12 0zM12 17v5",
  dashboard: "M3 13h8V3H3zM13 21h8V11h-8zM13 3v6h8V3zM3 21h8v-6H3z",
  settings: "M12 15a3 3 0 100-6 3 3 0 000 6zM12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1L7 17M17 7l2.1-2.1",
  pin: "M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0118 0zM12 13a3 3 0 100-6 3 3 0 000 6z",
  building: "M3 21h18M5 21V7l8-4 8 4v14M9 9h.01M13 9h.01M9 13h.01M13 13h.01M9 17h.01M13 17h.01",
  package: "M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 003 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16zM3.27 6.96L12 12.01l8.73-5.05M12 22.08V12",
  route: "M6 19a3 3 0 100-6 3 3 0 000 6zM18 11a3 3 0 100-6 3 3 0 000 6zM9 16h6a4 4 0 004-4v-1M15 8H9a4 4 0 00-4 4v1",
  alert: "M12 9v4M12 17h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z",
  upload: "M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M17 8l-5-5-5 5M12 3v12",
  download: "M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3",
  layers: "M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5",
  edit: "M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7M18.5 2.5a2.12 2.12 0 013 3L12 15l-4 1 1-4z",
  rotate: "M3 2v6h6M3 8a9 9 0 11-1 6",
  refresh: "M3 12a9 9 0 0115-6.7L21 8M21 12a9 9 0 01-15 6.7L3 16M21 4v4h-4M3 20v-4h4",
  user: "M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2M12 11a4 4 0 100-8 4 4 0 000 8z",
  list: "M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01",
  menu: "M3 6h18M3 12h18M3 18h18",
  filter: "M3 5h18l-7 9v6l-4-2v-4z",
  sort: "M7 4v16M3 16l4 4 4-4M17 20V4M13 8l4-4 4 4",
  columns: "M4 4h16v16H4zM9.3 4v16M14.7 4v16",
  rows: "M4 5h16M4 10h16M4 15h16M4 20h16",
  search: "M11 19a8 8 0 110-16 8 8 0 010 16zm10 2l-4.35-4.35",
  bell: "M18 8a6 6 0 00-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.73 21a2 2 0 01-3.46 0",
  moon: "M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z",
  save: "M19 21l-7-5-7 5V5a2 2 0 012-2h10a2 2 0 012 2z",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  plus: "M12 5v14M5 12h14",
  check: "M5 12l5 5L20 7",
  x: "M18 6L6 18M6 6l12 12",
  chevronDown: "M6 9l6 6 6-6",
  chevronEnd: "M9 6l6 6-6 6",
  back: "M15 6l-6 6 6 6",
  mail: "M3 5h18v14H3zM3 6l9 7 9-7",
  chat: "M21 11.5a8.4 8.4 0 01-12.3 7.4L3 21l2.1-5.7A8.4 8.4 0 1121 11.5z",
  phone: "M22 16.92v3a2 2 0 01-2.18 2A19.8 19.8 0 013.1 4.18 2 2 0 015.1 2h3a2 2 0 012 1.72c.13 1 .36 1.9.7 2.8a2 2 0 01-.45 2.1L9.1 9.9a16 16 0 006 6l1.27-1.27a2 2 0 012.1-.45c.9.34 1.8.57 2.8.7A2 2 0 0122 16.92z",
  scan: "M3 7V3h4M21 7V3h-4M3 17v4h4M21 17v4h-4M7 12h10",
  flag: "M4 22V3h14l-3 5 3 5H4",
  cash: "M2 6h20v12H2zM12 15a3 3 0 100-6 3 3 0 000 6z",
  offline: "M2 2l20 20M5 12.5a10 10 0 015-2.7M8.5 16a5 5 0 017 0M12 20h.01M19 12.5a10 10 0 00-3-2.1",
  send: "M3 11l19-9-9 19-2-8z",
  clock: "M12 21a9 9 0 100-18 9 9 0 000 18zM12 7v5l3 2",
  panel: "M3 4h18v16H3zM15 4v16",
  copy: "M8 8h12v12H8zM16 8V4H4v12h4",
  print: "M7 8V3h10v5M7 17H4v-8h16v8h-3M7 14h10v7H7z",
  key: "M7.5 20a4.5 4.5 0 100-9 4.5 4.5 0 000 9zM10.7 12.3L20 3M16 7l3 3",
  keyboard: "M3 6h18v12H3zM7 10h.01M11 10h.01M15 10h.01M8 14h8",
  signOut: "M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9",
} as const;

export type IconName = keyof typeof PATHS;
export const isIconName = (name: unknown): name is IconName => typeof name === "string" && Object.hasOwn(PATHS, name);

/** Icons that point somewhere and must mirror in Arabic. */
const DIRECTIONAL = new Set<IconName>(["back", "chevronEnd", "send", "rotate", "signOut"]);

export function Icon({ name, size = 16, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={name === "more" ? 2.8 : 1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn("shrink-0", DIRECTIONAL.has(name) && "rtl:-scale-x-100", className)}
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
