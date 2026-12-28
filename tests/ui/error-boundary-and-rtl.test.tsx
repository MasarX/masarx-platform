import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { EmptyState } from "../../packages/ui/src/empty-state";
import { ErrorBoundary } from "../../packages/ui/src/error-boundary";
import { ErrorState } from "../../packages/ui/src/error-state";
import { createUiTranslator } from "../../packages/ui/src/i18n";

function Crashable({ shouldThrow, label = "Recovered content" }: { shouldThrow: boolean; label?: string }) {
  if (shouldThrow) throw new Error("synthetic render crash");
  return <div>{label}</div>;
}

describe("ErrorState, EmptyState, and ErrorBoundary accessibility and recovery", () => {
  test("EmptyState defaults to polite status with data-state=empty", () => {
    render(<EmptyState title="No items" description="Nothing yet" />);
    const status = screen.getByRole("status");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(status).toHaveAttribute("data-state", "empty");
  });

  test("ErrorState exposes role=alert with data-state=error and honors explicit Arabic locale", () => {
    const ar = createUiTranslator("ui.feedback.error", { locale: "ar" });
    render(<ErrorState locale="ar" onAction={jest.fn()} />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveAttribute("data-state", "error");
    expect(alert).not.toHaveAttribute("aria-live");
    expect(alert).toHaveTextContent(ar("title"));
    expect(screen.getByRole("button", { name: ar("action") })).toBeInTheDocument();
  });

  test("ErrorBoundary renders an accessible default fallback and recovers on retry", () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      let shouldThrow = true;
      const Wrapper = () => <Crashable shouldThrow={shouldThrow} />;
      render(
        <ErrorBoundary>
          <Wrapper />
        </ErrorBoundary>
      );

      const alert = screen.getByRole("alert");
      expect(alert).toHaveAttribute("data-state", "error");

      shouldThrow = false;
      fireEvent.click(screen.getByRole("button", { name: /try again/i }));
      expect(screen.getByText("Recovered content")).toBeInTheDocument();
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("ErrorBoundary supports render-function reset and resets automatically when resetKey changes", () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const { rerender } = render(
        <ErrorBoundary
          resetKey="doc-a"
          fallback={({ reset }) => (
            <div role="alert">
              <span>Preview failed</span>
              <button type="button" onClick={reset}>
                Retry preview
              </button>
            </div>
          )}
        >
          <Crashable shouldThrow />
        </ErrorBoundary>
      );

      expect(screen.getByRole("alert")).toHaveTextContent("Preview failed");

      rerender(
        <ErrorBoundary
          resetKey="doc-b"
          fallback={({ reset }) => (
            <div role="alert">
              <span>Preview failed</span>
              <button type="button" onClick={reset}>
                Retry preview
              </button>
            </div>
          )}
        >
          <Crashable shouldThrow={false} label="New PDF ready" />
        </ErrorBoundary>
      );

      expect(screen.getByText("New PDF ready")).toBeInTheDocument();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
