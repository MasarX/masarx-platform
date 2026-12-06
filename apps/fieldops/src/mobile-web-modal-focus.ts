// Shared web modal overlay keyboard and focus manager for FieldOps overlays
// (AppDrawer, BottomSheet). Replaces react-native-web's ModalAnimation and
// ModalFocusTrap on web so closing tears down immediately (no 250 ms exit
// focus trap) and never steals focus from a newly focused destination or
// restores focus back to the opener after navigation (#1920; WCAG 2.2
// SC 2.1.1, 2.1.2, 2.4.3).

import * as React from "react";
import { Platform, type ViewStyle } from "react-native";

const FOCUSABLE_SELECTOR = "a[href], button, input, select, textarea, [tabindex]";
// Active web overlays, oldest first, so only the topmost answers Escape/Tab.
const OPEN_WEB_OVERLAYS: HTMLElement[] = [];

/** Full-viewport web overlay container positioned above screens and bottom sheets. */
export const FIELDOPS_WEB_MODAL_OVERLAY_STYLE = {
  position: "fixed",
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  zIndex: 40,
} as unknown as ViewStyle;

function getDocument(): Document | null {
  return typeof globalThis.document === "undefined" ? null : globalThis.document;
}

function getFocusableElements(panel: HTMLElement): HTMLElement[] {
  return Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.tabIndex >= 0 && !el.hasAttribute("disabled") && el.getAttribute("aria-disabled") !== "true",
  );
}

function isExternalFocusedElement(active: Element | null, doc: Document, panel: HTMLElement): boolean {
  if (active === null) return false;
  if (active === doc.body || active === doc.documentElement) return false;
  if (panel.contains(active)) return false;
  return active.isConnected === true;
}

export interface WebModalFocusOptions {
  readonly visible: boolean;
  readonly onClose: () => void;
}

export interface WebModalFocusHandle<T = unknown> {
  readonly panelRef: React.RefObject<T | null>;
  /** Prevent close-time focus restoration to the opener (e.g. drawer navigation). */
  readonly suppressRestoreFocus: () => void;
  /** Re-enable close-time focus restoration (e.g. Escape or backdrop dismissal). */
  readonly allowRestoreFocus: () => void;
}

export function useWebModalFocus<T = unknown>(
  options: WebModalFocusOptions,
): WebModalFocusHandle<T> {
  const { visible, onClose } = options;
  const panelRef = React.useRef<T | null>(null);
  const openerRef = React.useRef<HTMLElement | null>(null);
  const suppressRestoreRef = React.useRef(false);
  const handleEscapeClose = React.useEffectEvent(() => {
    suppressRestoreRef.current = false;
    onClose();
  });

  const suppressRestoreFocus = React.useCallback(() => {
    suppressRestoreRef.current = true;
  }, []);

  const allowRestoreFocus = React.useCallback(() => {
    suppressRestoreRef.current = false;
  }, []);

  // Capture the triggering element before newly mounted children run autoFocus
  // (via the !visible layout cleanup during commitMutationEffects) and when
  // mounted directly with visible=true.
  React.useLayoutEffect(() => {
    if (Platform?.OS !== "web") return undefined;
    if (!visible) {
      return () => {
        const doc = getDocument();
        const active = doc?.activeElement as HTMLElement | null;
        if (active !== null && active !== undefined) {
          openerRef.current = active;
        }
      };
    }
    const doc = getDocument();
    if (doc === null) return undefined;
    const active = doc.activeElement as HTMLElement | null;
    const panel = panelRef.current as unknown as HTMLElement | null;
    if (active !== null && (panel === null || !panel.contains(active))) {
      openerRef.current = active;
    }
    return undefined;
  }, [visible]);

  React.useEffect(() => {
    if (Platform?.OS !== "web" || !visible) return undefined;
    const doc = getDocument();
    const panel = panelRef.current as unknown as HTMLElement | null;
    if (doc === null || panel === null) return undefined;

    suppressRestoreRef.current = false;
    const active = doc.activeElement as HTMLElement | null;
    const alreadyInside = active !== null && active !== panel && panel.contains(active);
    const savedOpener = openerRef.current;
    const opener =
      savedOpener !== null && !panel.contains(savedOpener)
        ? savedOpener
        : !alreadyInside
          ? active
          : null;

    OPEN_WEB_OVERLAYS.push(panel);
    if (!alreadyInside) {
      (getFocusableElements(panel)[0] ?? panel).focus();
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || OPEN_WEB_OVERLAYS[OPEN_WEB_OVERLAYS.length - 1] !== panel) {
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        handleEscapeClose();
        return;
      }
      if (event.key !== "Tab") return;
      const items = getFocusableElements(panel);
      const current = doc.activeElement;
      const inside = current !== panel && current !== null && panel.contains(current);
      const edge = event.shiftKey ? items[0] : items[items.length - 1];
      if (items.length === 0 || !inside || current === edge) {
        event.preventDefault();
        ((event.shiftKey ? items[items.length - 1] : items[0]) ?? panel).focus();
      }
    };

    doc.addEventListener("keydown", onKeyDown);
    return () => {
      doc.removeEventListener("keydown", onKeyDown);
      const index = OPEN_WEB_OVERLAYS.indexOf(panel);
      if (index >= 0) OPEN_WEB_OVERLAYS.splice(index, 1);
      openerRef.current = null;

      const suppressRestore = suppressRestoreRef.current;
      suppressRestoreRef.current = false;
      if (suppressRestore) return;

      // Never pull focus back to the opener when another element outside the
      // overlay already holds focus (e.g. a newly focused screen or input).
      if (isExternalFocusedElement(doc.activeElement, doc, panel)) {
        return;
      }
      if (opener !== null && !panel.contains(opener) && opener.isConnected === true) {
        opener.focus();
      }
    };
  }, [visible]);

  return { panelRef, suppressRestoreFocus, allowRestoreFocus };
}
