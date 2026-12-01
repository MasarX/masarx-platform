"use client";

import * as React from "react";
import { createUiTranslator } from "../i18n";

type KeyboardShortcutsModalProps = {
  open: boolean;
  onClose: () => void;
};

const isMac = typeof navigator !== "undefined" && /Mac|iPod|iPhone|iPad/.test(navigator.userAgent);
const mod = isMac ? "\u2318" : "Ctrl";

// Key names stay as written; descriptions and the mouse gesture are catalog keys under ui.labelDesigner.canvas.
type Shortcut = { descriptionKey: string } & ({ key: string } | { keyLabelKey: string });

const SHORTCUTS: Shortcut[] = [
  { key: `${mod}+Z`, descriptionKey: "undo" },
  { key: `${mod}+Shift+Z`, descriptionKey: "redo" },
  { key: `${mod}+C`, descriptionKey: "copy" },
  { key: `${mod}+V`, descriptionKey: "paste" },
  { key: `${mod}+D`, descriptionKey: "duplicate" },
  { key: "Delete / Backspace", descriptionKey: "shortcuts.deleteSelected" },
  { key: "Escape", descriptionKey: "shortcuts.deselect" },
  { key: "\u2190 \u2191 \u2192 \u2193", descriptionKey: "shortcuts.nudgeSmall" },
  { key: "Shift+Arrow", descriptionKey: "shortcuts.nudgeLarge" },
  { key: "Shift+Click", descriptionKey: "shortcuts.multiSelect" },
  { key: `${mod}+]`, descriptionKey: "bringForward" },
  { key: `${mod}+[`, descriptionKey: "sendBackward" },
  { key: `${mod}+Shift+]`, descriptionKey: "bringToFront" },
  { key: `${mod}+Shift+[`, descriptionKey: "sendToBack" },
  { keyLabelKey: "shortcuts.doubleClickText", descriptionKey: "shortcuts.inlineEdit" },
  { key: "Space+Drag", descriptionKey: "shortcuts.panCanvas" },
  { key: "Ctrl+Scroll", descriptionKey: "shortcuts.zoom" },
  { key: `${mod}+/`, descriptionKey: "keyboardShortcuts" },
];

export function KeyboardShortcutsModal({ open, onClose }: KeyboardShortcutsModalProps) {
  const t = React.useMemo(() => createUiTranslator("ui.labelDesigner.canvas"), []);
  // Close on Escape
  React.useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
      onClick={onClose}
      data-testid="keyboard-shortcuts-modal"
    >
      <div
        className="mx-4 max-h-[80vh] w-full max-w-md overflow-y-auto rounded-xl bg-ui-surface p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-ui-ink">{t("keyboardShortcuts")}</h2>
          <button
            type="button"
            onClick={onClose}
            className="text-ui-muted hover:text-ui-ink text-lg leading-none"
            aria-label={t("shortcuts.close")}
          >
            {"×"}
          </button>
        </div>
        <div className="space-y-1">
          {SHORTCUTS.map((shortcut) => (
            <div key={shortcut.descriptionKey} className="flex items-center justify-between py-1">
              <span className="text-xs text-ui-muted">{t(shortcut.descriptionKey)}</span>
              <kbd className="rounded bg-ui-highlight px-2 py-0.5 text-[11px] font-mono text-ui-ink">
                {"key" in shortcut ? shortcut.key : t(shortcut.keyLabelKey)}
              </kbd>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
