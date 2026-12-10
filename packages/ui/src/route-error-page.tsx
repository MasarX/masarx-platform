"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { ErrorState } from "./error-state";
import { reportClientError, resolveRequestIdFromDigest } from "./reporting";

const reportedErrors = new WeakSet<Error>();

type RouteErrorPageProps = {
  error: Error & { digest?: string };
  reset: () => void;
};

/**
 * Shared error boundary component for Next.js route error.tsx files.
 * Wraps ErrorState, whose catalog "Try again" action resets and calls router.refresh().
 */
export function RouteErrorPage({ error, reset }: RouteErrorPageProps) {
  const router = useRouter();

  React.useEffect(() => {
    if (reportedErrors.has(error)) return;
    reportedErrors.add(error);
    reportClientError(error, {
      context: "RouteErrorPage",
      digest: error.digest,
      requestId: resolveRequestIdFromDigest(error.digest),
      includeDetails: false,
    });
  }, [error]);

  const handleRetry = React.useCallback(() => {
    reset();
    router.refresh();
  }, [reset, router]);

  return (
    <ErrorState
      error={error}
      onAction={handleRetry}
      variant="page"
      testId="route-error-page"
    />
  );
}
