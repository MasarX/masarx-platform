"use client";

import * as React from "react";
import type { UiDirection } from "./direction-utils";

export const DirectionContext = React.createContext<UiDirection | null>(null);

export function DirectionProvider({
  dir,
  children,
}: {
  dir: UiDirection;
  children?: React.ReactNode;
}) {
  return (
    <DirectionContext.Provider value={dir}>
      {children ?? null}
    </DirectionContext.Provider>
  );
}
