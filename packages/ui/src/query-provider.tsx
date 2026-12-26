"use client";

import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

type QueryProviderProps = {
  children: React.ReactNode;
  /** The signed-in person. Null when signed out. */
  userId: string | null;
  /** The organization the person works in now. Null when it could not be read. */
  organizationId: string | null;
};

/**
 * One cache per person and organization. When either changes the pages below start again with an
 * empty cache, so nobody sees rows read for someone else in the same browser tab.
 */
export function QueryProvider({ children, userId, organizationId }: QueryProviderProps) {
  const [owner, setOwner] = React.useState({ userId, organizationId });
  // A failed context read leaves the organization unknown; for the same person that is no change.
  const nextOrganizationId =
    userId === owner.userId ? (organizationId ?? owner.organizationId) : organizationId;
  if (userId !== owner.userId || nextOrganizationId !== owner.organizationId) {
    setOwner({ userId, organizationId: nextOrganizationId });
  }

  return (
    <OwnedQueryProvider key={JSON.stringify([owner.userId, owner.organizationId])}>
      {children}
    </OwnedQueryProvider>
  );
}

function OwnedQueryProvider({ children }: { children: React.ReactNode }) {
  const [client] = React.useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 30_000,
            refetchOnWindowFocus: false,
            retry: 1,
            retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 3000),
          },
        },
      })
  );

  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
