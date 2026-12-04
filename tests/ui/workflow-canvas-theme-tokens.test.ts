import * as fs from "fs";
import * as path from "path";
import { THEMES, contrast, rgb } from "./ui-token-contrast";

// #1528: the React Flow overrides take every colour from the --ui-* tokens, so the canvas follows data-theme.
const CSS = fs
  .readFileSync(path.join(__dirname, "..", "..", "packages/ui/src/workflow-canvas/workflow-canvas-theme.css"), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "");
// The --ui-* token a React Flow variable maps to (`--xy-edge-stroke: rgb(var(--ui-muted))` -> `--ui-muted`).
const mapped = (v: string) => CSS.match(new RegExp(`${v}\\s*:\\s*rgb\\(var\\((--ui-[\\w-]+)\\)\\)`))?.[1] ?? `${v} (unmapped)`;

describe("workflow canvas theme", () => {
  it("has no raw colour values", () => {
    expect(CSS.match(/#[0-9a-f]{3,8}\b/gi) ?? []).toEqual([]);
    expect(CSS.match(/\b(?:rgba?|hsla?)\(\s*[\d.]/gi) ?? []).toEqual([]);
  });

  it.each(Object.entries(THEMES))("uses only tokens the %s theme defines", (_theme, vars) => {
    const used = [...new Set([...CSS.matchAll(/var\((--ui-[\w-]+)\)/g)].map((m) => m[1]!))];
    expect(used.length).toBeGreaterThan(0);
    expect(used.filter((token) => vars[token] === undefined)).toEqual([]);
  });

  // WCAG 2.2 AA 1.4.11: edges need 3:1 on the canvas page, control icons on the control face.
  it.each(Object.entries(THEMES))("keeps edges and control icons at 3:1 in the %s theme", (_theme, vars) => {
    const c = (token: string) => rgb(token, vars);
    const ratios = ["--xy-edge-stroke", "--xy-edge-stroke-selected", "--xy-connectionline-stroke"].flatMap((stroke) =>
      ["--ui-paper", "--ui-surface"].map((page) => ({ stroke, page, ok: contrast(c(mapped(stroke)), c(page)) >= 3 })),
    );
    expect(ratios.filter((r) => !r.ok)).toEqual([]);
    expect(contrast(c(mapped("--xy-controls-button-color")), c(mapped("--xy-controls-button-background")))).toBeGreaterThanOrEqual(3);
  });
});
