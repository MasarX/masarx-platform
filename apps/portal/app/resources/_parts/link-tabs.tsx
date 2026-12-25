"use client";

import Link from "next/link";
import { useQueries } from "@tanstack/react-query";
import { createUiClient } from "@masarx/api";
import { cn } from "@masarx/ui/client";

export type LinkTab = {
  href: string;
  label: string;
  active: boolean;
  /** Shows how many rows this list holds. */
  countOf?: string;
};

/** Pages that are views of one screen: each keeps its own address. */
export function LinkTabs({ label, tabs }: { label: string; tabs: LinkTab[] }) {
  const counts = useQueries({
    queries: tabs.map((tab) => ({
      queryKey: ["portal-count", tab.countOf],
      enabled: Boolean(tab.countOf),
      staleTime: 30_000,
      retry: false,
      queryFn: async () => (await createUiClient().listResource(tab.countOf!, {}, 1, 0, null)).total ?? null,
    })),
  });
  return (
    <nav aria-label={label} className="overflow-x-auto border-b border-ui-border">
      <ul className="flex">
        {tabs.map((tab, index) => {
          const count = counts[index]?.data;
          return (
            <li key={tab.href} className="shrink-0">
              <Link
                href={tab.href}
                aria-current={tab.active ? "page" : undefined}
                className={cn(
                  "flex min-h-[44px] items-center gap-1.5 whitespace-nowrap border-b-2 px-3 font-medium no-underline hover:text-ui-ink md:min-h-[40px]",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent",
                  tab.active ? "border-ui-accent text-ui-ink" : "border-transparent text-ui-muted"
                )}
              >
                {tab.label}
                {typeof count === "number" ? <span className="font-mono text-xs text-ui-subtle">{count}</span> : null}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
