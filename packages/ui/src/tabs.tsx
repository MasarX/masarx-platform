"use client";

import * as React from "react";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import { useUiDirection } from "./direction";
import { guardHydratedTriggerChild, useHydrated } from "./hooks/use-hydrated";
import { cn } from "./utils";

export const Tabs = React.forwardRef<
  HTMLDivElement,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Root>
>(function Tabs({ dir, ...props }, ref) {
  const resolvedDir = useUiDirection(dir);
  return <TabsPrimitive.Root ref={ref} dir={resolvedDir} {...props} />;
});
Tabs.displayName = "Tabs";

/**
 * Tabs list container with pill styling.
 */
export function TabsList({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof TabsPrimitive.List>) {
  return (
    <TabsPrimitive.List
      className={cn(
        "inline-flex items-center gap-1 border-b border-ui-border",
        className
      )}
      {...props}
    />
  );
}

export function TabsTrigger({
  asChild,
  children,
  className,
  disabled,
  "aria-busy": ariaBusy,
  ...props
}: React.ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>) {
  const hydrated = useHydrated();
  const resolvedDisabled = disabled || !hydrated;
  const resolvedAriaBusy = ariaBusy ?? (!hydrated ? true : undefined);
  return (
    <TabsPrimitive.Trigger
      asChild={asChild}
      className={cn(
        "-mb-px border-b-2 border-transparent px-3 py-2 text-xs font-medium text-ui-muted transition hover:text-ui-ink data-[state=active]:border-ui-ink data-[state=active]:text-ui-ink",
        !hydrated && "disabled:opacity-100",
        className
      )}
      {...(resolvedDisabled
        ? { disabled: true }
        : disabled !== undefined
          ? { disabled }
          : {})}
      {...(resolvedAriaBusy !== undefined ? { "aria-busy": resolvedAriaBusy } : {})}
      {...props}
    >
      {guardHydratedTriggerChild(children, asChild, hydrated, ariaBusy)}
    </TabsPrimitive.Trigger>
  );
}

export function TabsContent({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content className={cn("pt-4", className)} {...props} />
  );
}
