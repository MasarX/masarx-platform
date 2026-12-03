import * as fs from "fs";
import * as path from "path";
import * as React from "react";
import { render, screen } from "@testing-library/react";
import { WorkflowStepNode } from "../../packages/ui/src/workflow-canvas/nodes/workflow-step-node";
import { THEMES, contrast, over, rgb, tokenOf, type Rgb } from "./ui-token-contrast";

// Handles need a React Flow store; the badge under test does not.
jest.mock("../../packages/ui/src/workflow-canvas/nodes/node-handle", () => ({ NodeHandle: () => null }));

// #1528: shared UI badges and labels use semantic --ui-* token pairs (4.5:1 in both themes) and the type scale.
const SRC = path.join(__dirname, "..", "..", "packages/ui/src");

describe("workflow disabled-step badge", () => {
  it("uses a semantic token pair at 4.5:1 in both themes, a type-scale size and no faded ancestor", () => {
    const props = {
      id: "s1",
      selected: false,
      data: { stepId: "s1", operationName: "notify_v1", handlerKey: "notify_v1", enabled: false, runStatus: null, runDurationMs: null, stepIndex: 1 },
    } as unknown as React.ComponentProps<typeof WorkflowStepNode>;
    render(<WorkflowStepNode {...props} />);

    const badge = screen.getByTestId("workflow-step-node-off");
    expect(badge.className).toMatch(/(?:^|\s)text-xs(?=\s|$)/);
    expect(badge.className).not.toMatch(/text-\[/);
    const fg = tokenOf(badge.className, "text");
    const bg = tokenOf(badge.className, "bg");
    for (const [theme, vars] of Object.entries(THEMES)) {
      expect({ theme, ratio: contrast(rgb(fg, vars), rgb(bg, vars)) >= 4.5 }).toEqual({ theme, ratio: true });
    }
    // Opacity on the node would lower the rendered contrast below the token pair's.
    for (let el: HTMLElement | null = badge; el; el = el.parentElement) {
      expect(el.className).not.toMatch(/(?:^|\s)opacity-\d/);
    }
  });
});

describe("token pairs this change introduces", () => {
  it.each(Object.entries(THEMES))("meet 4.5:1 in the %s theme", (_theme, vars) => {
    const c = (t: string) => rgb(t, vars);
    // Check glyph on a solid success fill (shipment stepper, onboarding checklist).
    expect(contrast(c("--ui-surface"), c("--ui-success"))).toBeGreaterThanOrEqual(4.5);
    // Column resize readout: paper text on 85% ink over the table surface.
    expect(contrast(c("--ui-paper"), over(c("--ui-ink"), 0.85, c("--ui-surface")))).toBeGreaterThanOrEqual(4.5);
    // Proof-of-delivery photo caption: paper text on 80% ink over any photo, black or white.
    for (const photo of [[0, 0, 0], [255, 255, 255]] as Rgb[]) {
      expect(contrast(c("--ui-paper"), over(c("--ui-ink"), 0.8, photo))).toBeGreaterThanOrEqual(4.5);
    }
  });
});

// Raw Tailwind palette classes skip the theme tokens; arbitrary pixel sizes skip the type scale.
const RAW_PALETTE =
  /(?<![\w-])(?:bg|text|border|ring|ring-offset|from|to|via|fill|stroke|divide|outline|placeholder|shadow|accent|caret|decoration)-(?:gray|slate|zinc|neutral|stone|red|green|blue|amber|yellow|emerald|orange|sky|indigo|violet|purple|pink|rose|teal|cyan|lime|fuchsia|white|black)(?:-\d+)?(?![\w-])/g;
const OFF_SCALE_SIZE = /(?<![\w-])text-\[\d+(?:\.\d+)?(?:px|rem|em)\]/g;

// Each exception carries no themed text.
const ALLOWED: Record<string, string[]> = {
  // Dialog scrims: a theme-independent dark veil with no text on it.
  "drawer.tsx": ["bg-black"],
  "modal.tsx": ["bg-black"],
  "label-designer/asset-picker-modal.tsx": ["bg-black"],
  "label-designer/keyboard-shortcuts-modal.tsx": ["bg-black"],
  // The printed label and the captured signature stay on white paper in every theme.
  "label-designer/canvas/label-canvas.tsx": ["bg-white"],
  "pod/pod-viewer.tsx": ["bg-white"],
};

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.tsx?$/.test(entry.name) && !/\.(stories|test)\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

describe("shared UI class guard", () => {
  it("uses semantic tokens and the type scale outside the documented exceptions", () => {
    const found: Record<string, string[]> = {};
    for (const file of sources(SRC)) {
      const rel = path.relative(SRC, file).split(path.sep).join("/");
      const text = fs.readFileSync(file, "utf8");
      const hits = [...(text.match(RAW_PALETTE) ?? []), ...(text.match(OFF_SCALE_SIZE) ?? [])].filter(
        (cls) => !(ALLOWED[rel] ?? []).includes(cls),
      );
      if (hits.length > 0) found[rel] = hits;
    }
    expect(found).toEqual({});
  });
});
