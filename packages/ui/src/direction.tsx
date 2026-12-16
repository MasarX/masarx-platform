"use client";

import * as React from "react";
import { DirectionContext, DirectionProvider } from "./direction-context";
import {
  normalizeUiDirection,
  resolveUiDirection,
  type UiDirection,
} from "./direction-utils";

export { DirectionProvider };
export type { UiDirection };

function subscribeDocumentDirection(onChange: () => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
    return () => {};
  }
  const root = document.documentElement;
  if (!root) return () => {};
  const observer = new MutationObserver(onChange);
  observer.observe(root, { attributes: true, attributeFilter: ["dir"] });
  return () => observer.disconnect();
}

function getClientDocumentDirection(): UiDirection | null {
  if (typeof document === "undefined") return null;
  return normalizeUiDirection(document.documentElement?.getAttribute("dir"));
}

function getServerDocumentDirection(): UiDirection | null {
  return null;
}

/**
 * Resolves active text direction for Radix primitives that otherwise default to "ltr".
 * Precedence: explicit prop -> DirectionProvider -> <html dir> -> configured UI locale.
 */
export function useUiDirection(explicitDir?: UiDirection): UiDirection {
  const contextDir = React.useContext(DirectionContext);
  const documentDir = React.useSyncExternalStore(
    subscribeDocumentDirection,
    getClientDocumentDirection,
    getServerDocumentDirection
  );
  return explicitDir ?? contextDir ?? documentDir ?? resolveUiDirection();
}
