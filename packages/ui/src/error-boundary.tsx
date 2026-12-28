"use client";
import * as React from "react";
import { ErrorState } from "./error-state";
import { reportClientError } from "./reporting";

type ErrorBoundaryFallback =
  | React.ReactNode
  | ((params: { reset: () => void }) => React.ReactNode);

type ErrorBoundaryProps = {
  children: React.ReactNode;
  fallback?: ErrorBoundaryFallback;
  onError?: (error: Error) => void;
  onReset?: () => void;
  /** Changing this value clears a caught error so new inputs can render cleanly. */
  resetKey?: unknown;
};

type ErrorBoundaryState = {
  hasError: boolean;
  error: Error | null;
};

/**
 * Error boundary that renders a fallback when child components throw.
 */
export class ErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { hasError: false, error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error) {
    this.props.onError?.(error);
    reportClientError(error, { context: "ErrorBoundary" });
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (
      this.state.hasError &&
      this.props.resetKey !== undefined &&
      !Object.is(prevProps.resetKey, this.props.resetKey)
    ) {
      this.setState({ hasError: false, error: null });
    }
  }

  private reset = () => {
    this.props.onReset?.();
    this.setState({ hasError: false, error: null });
  };

  render() {
    if (this.state.hasError) {
      if (typeof this.props.fallback === "function") {
        return this.props.fallback({ reset: this.reset });
      }
      if (this.props.fallback !== undefined) {
        return this.props.fallback;
      }
      return <ErrorState error={this.state.error} onAction={this.reset} />;
    }
    return this.props.children;
  }
}
