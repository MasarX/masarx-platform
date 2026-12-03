import * as React from "react";
import { render, screen } from "@testing-library/react";
import { CanvasLayersPanel } from "../../packages/ui/src/label-designer/canvas/canvas-layers-panel";
import { THEMES, contrast, rgb, tokenOf } from "./ui-token-contrast";

// #1528: the selected layer row's text on its background, from the shipped token values, meets WCAG 2.2 AA 1.4.3.
const DARK_VARIANT = "[[data-theme=dark]_&]:";

describe("label designer selected layer row contrast", () => {
  it.each(Object.entries(THEMES))("reaches 4.5:1 in the %s theme", (theme, vars) => {
    const blocks = [{ type: "text" as const, x: 10, y: 10, width: 100, height: 20, name: "Title" }];
    render(<CanvasLayersPanel blocks={blocks} selectedIndices={[0]} onSelect={jest.fn()} onBlocksChange={jest.fn()} />);
    const className = screen.getByTestId("layer-0").className;
    const variant = theme === "dark" && className.includes(DARK_VARIANT) ? DARK_VARIANT : "";
    const text = rgb(tokenOf(className, "text", variant), vars);
    const background = rgb(tokenOf(className, "bg", variant), vars);
    expect(contrast(text, background)).toBeGreaterThanOrEqual(4.5);
  });
});
