import * as React from "react";
import { render, screen, fireEvent } from "@testing-library/react";

const mockRefresh = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mockRefresh }),
}));

import * as reporting from "../../packages/ui/src/reporting";
import { RouteErrorPage } from "../../packages/ui/src/route-error-page";

beforeEach(() => {
  mockRefresh.mockClear();
});

afterEach(() => {
  jest.restoreAllMocks();
  reporting.setUiReporter(null);
});

test("renders error state with testId", () => {
  const error = new Error("Something went wrong");
  render(<RouteErrorPage error={error} reset={jest.fn()} />);
  expect(screen.getByTestId("route-error-page")).toBeInTheDocument();
});

test("displays the error message in details", () => {
  const error = new Error("fetch failed");
  render(<RouteErrorPage error={error} reset={jest.fn()} />);
  // The error detail toggle should be present
  const toggle = screen.getByTestId("route-error-page-details-toggle");
  expect(toggle).toBeInTheDocument();
});

test("Try Again button calls reset and router.refresh", () => {
  const error = new Error("network error");
  const resetFn = jest.fn();
  render(<RouteErrorPage error={error} reset={resetFn} />);

  const tryAgainButton = screen.getByRole("button", { name: /try again/i });
  fireEvent.click(tryAgainButton);

  expect(resetFn).toHaveBeenCalledTimes(1);
  expect(mockRefresh).toHaveBeenCalledTimes(1);
});

test("renders with page variant and alert semantics", () => {
  const error = new Error("oops");
  render(<RouteErrorPage error={error} reset={jest.fn()} />);
  // ErrorState with page variant renders an alert with data-state="error"
  const alert = screen.getByRole("alert");
  expect(alert).toBeInTheDocument();
  expect(alert).toHaveAttribute("data-state", "error");
});

test("reports each route error instance once and still retries", () => {
  const reportClientError = jest.spyOn(reporting, "reportClientError");
  const reporter = jest.fn();
  reporting.setUiReporter(reporter);
  const requestId = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
  const digest = `request:${requestId}`;
  const error = Object.assign(new Error("Could not load user@example.test"), {
    digest,
    name: "user@example.test",
  });
  const reset = jest.fn();
  const page = (currentError: typeof error) => (
    <React.StrictMode>
      <RouteErrorPage error={currentError} reset={reset} />
    </React.StrictMode>
  );
  const { rerender, unmount } = render(page(error));
  const context = "RouteErrorPage";

  expect(reportClientError).toHaveBeenCalledTimes(1);
  expect(reportClientError).toHaveBeenCalledWith(
    error,
    expect.objectContaining({ context, digest, requestId })
  );
  expect(reporter).toHaveBeenCalledWith({
    type: "ui.error",
    timestamp: expect.any(String),
    context,
    digest,
    requestId,
    meta: { requestId },
    name: "Error",
    message: "Unexpected error",
  });

  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  rerender(page(error));
  expect(reset).toHaveBeenCalledTimes(1);
  expect(mockRefresh).toHaveBeenCalledTimes(1);
  expect(reportClientError).toHaveBeenCalledTimes(1);

  const nextError = Object.assign(new Error("Route failed again"), { digest });
  rerender(page(nextError));
  expect(reportClientError).toHaveBeenCalledTimes(2);
  expect(reportClientError).toHaveBeenLastCalledWith(
    nextError,
    expect.objectContaining({ context, digest, requestId })
  );

  unmount();
  render(page(error));
  expect(reportClientError).toHaveBeenCalledTimes(2);
});
