"use client";

import * as React from "react";
import { scrollRegionProps } from "../../scroll-region";
import { useLabelDesignerTranslator } from "../i18n";
import type { TemplateBlock } from "./canvas-types";

type CanvasLayersPanelProps = {
  blocks: TemplateBlock[];
  selectedIndices: number[];
  readOnly?: boolean;
  locale?: string;
  onSelect: (index: number) => void;
  onBlocksChange: (blocks: TemplateBlock[]) => void;
};

// One --ui-* pair serves both themes (#1528); the data-theme variants repeat it as tests/ui/label-designer-layer-row-dark.test.tsx:28-29 pins them.
const SELECTED_ROW =
  "bg-ui-accent-soft text-ui-ink [[data-theme=dark]_&]:bg-ui-accent-soft [[data-theme=dark]_&]:text-ui-ink";

export function CanvasLayersPanel({
  blocks,
  selectedIndices,
  readOnly = false,
  locale,
  onSelect,
  onBlocksChange,
}: CanvasLayersPanelProps) {
  const t = useLabelDesignerTranslator("ui.labelDesigner.canvas", locale);
  const toggleVisibility = React.useCallback(
    (index: number, e: React.MouseEvent) => {
      e.stopPropagation();
      if (readOnly) return;
      const next = blocks.map((b, i) =>
        i === index ? { ...b, visible: b.visible === false ? true : false } : b,
      );
      onBlocksChange(next);
    },
    [blocks, onBlocksChange, readOnly],
  );

  const toggleLock = React.useCallback(
    (index: number, e: React.MouseEvent) => {
      e.stopPropagation();
      if (readOnly) return;
      const next = blocks.map((b, i) =>
        i === index ? { ...b, locked: !b.locked } : b,
      );
      onBlocksChange(next);
    },
    [blocks, onBlocksChange, readOnly],
  );

  return (
    <div className="space-y-1" data-testid="layers-panel">
      <p className="text-xs font-semibold tracking-wide text-ui-muted">
        {t("layers")}
      </p>
      <div {...scrollRegionProps(t("layerListLabel"), "max-h-48 overflow-y-auto space-y-0.5")}>
        {/* Render in reverse order so top layer is first */}
        {[...blocks].map((block, _originalIndex) => {
          const index = blocks.indexOf(block);
          const isSelected = selectedIndices.includes(index);
          const isHidden = block.visible === false;
          const isLocked = block.locked === true;
          const label = block.name || `${block.type} #${index}`;

          return (
            <div
              key={index}
              className={`flex items-center gap-1 rounded px-2 py-1 text-xs cursor-pointer ${
                isSelected ? SELECTED_ROW : "text-ui-ink hover:bg-ui-highlight"
              } ${isHidden ? "opacity-50" : ""}`}
              onClick={() => onSelect(index)}
              data-testid={`layer-${index}`}
            >
              <button
                type="button"
                className="inline-flex h-6 w-6 min-h-[24px] min-w-[24px] shrink-0 items-center justify-center rounded text-xs hover:bg-ui-highlight/70"
                onClick={(e) => toggleVisibility(index, e)}
                disabled={readOnly}
                title={isHidden ? t("hidden") : t("visible")}
                aria-label={isHidden ? t("hidden") : t("visible")}
                data-testid={`layer-${index}-visibility`}
              >
                {isHidden ? (
                  <EyeOffIcon />
                ) : (
                  <EyeIcon />
                )}
              </button>
              <button
                type="button"
                className="inline-flex h-6 w-6 min-h-[24px] min-w-[24px] shrink-0 items-center justify-center rounded text-xs hover:bg-ui-highlight/70"
                onClick={(e) => toggleLock(index, e)}
                disabled={readOnly}
                title={isLocked ? t("locked") : t("unlocked")}
                aria-label={isLocked ? t("locked") : t("unlocked")}
                data-testid={`layer-${index}-lock`}
              >
                {isLocked ? (
                  <LockIcon />
                ) : (
                  <UnlockIcon />
                )}
              </button>
              <span className="min-w-0 truncate">{label}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function EyeIcon() { return <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M1 8s3-5 7-5 7 5 7 5-3 5-7 5-7-5-7-5z" /><circle cx="8" cy="8" r="2" /></svg>; }
function EyeOffIcon() { return <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M1 8s3-5 7-5 7 5 7 5-3 5-7 5-7-5-7-5z" /><line x1="2" y1="14" x2="14" y2="2" /></svg>; }
function LockIcon() { return <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="3" y="7" width="10" height="7" rx="1" /><path d="M5 7V5a3 3 0 016 0v2" /></svg>; }
function UnlockIcon() { return <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="3" y="7" width="10" height="7" rx="1" /><path d="M5 7V5a3 3 0 016 0" /></svg>; }
