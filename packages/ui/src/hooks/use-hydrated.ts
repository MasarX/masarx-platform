"use client";

import * as React from "react";

const subscribe = () => () => {};
const getClientSnapshot = () => true;
const getServerSnapshot = () => false;

/**
 * Returns false during SSR and the initial hydration pass, then true once
 * React has hydrated the tree and attached client event handlers.
 */
export function useHydrated(): boolean {
  return React.useSyncExternalStore(
    subscribe,
    getClientSnapshot,
    getServerSnapshot
  );
}

type HydrationGuardedChildProps = {
  disabled?: boolean;
  "aria-busy"?: React.AriaAttributes["aria-busy"];
};

/**
 * Ensures Radix `asChild` trigger children stay disabled and marked busy during
 * SSR/pre-hydration even when the child passes `disabled={false}` (which would
 * otherwise override Slot props). Returns the child untouched after hydration.
 */
export function guardHydratedTriggerChild(
  children: React.ReactNode,
  asChild: boolean | undefined,
  hydrated: boolean,
  ariaBusy?: React.AriaAttributes["aria-busy"]
): React.ReactNode {
  if (hydrated || !asChild || !React.isValidElement(children)) {
    return children;
  }
  const childProps = children.props as HydrationGuardedChildProps;
  return React.cloneElement(
    children as React.ReactElement<HydrationGuardedChildProps>,
    {
      disabled: true,
      "aria-busy": childProps["aria-busy"] ?? ariaBusy ?? true,
    }
  );
}
