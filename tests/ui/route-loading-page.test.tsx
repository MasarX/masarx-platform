import { render, screen } from "@testing-library/react";
import { RouteLoadingPage } from "../../packages/ui/src/route-loading-page";

test("renders loading state with testId", () => {
  render(<RouteLoadingPage />);
  expect(screen.getByTestId("route-loading-page")).toBeInTheDocument();
});

test("marks the skeletons busy without deferring the loading message", () => {
  render(<RouteLoadingPage />);
  const el = screen.getByTestId("route-loading-page");
  expect(el).not.toHaveAttribute("aria-busy", "true");
  const busy = el.querySelector('[aria-busy="true"]');
  expect(busy).toContainElement(screen.getByTestId("loading-state-header"));
  for (const skeleton of el.querySelectorAll(".ui-shimmer")) {
    expect(busy).toContainElement(skeleton);
  }
});

test("has role status on the wrapper", () => {
  render(<RouteLoadingPage />);
  const el = screen.getByTestId("route-loading-page");
  expect(el).toHaveAttribute("role", "status");
});

test("renders shimmer skeleton lines", () => {
  const { container } = render(<RouteLoadingPage />);
  const skeletons = container.querySelectorAll(".ui-shimmer");
  expect(skeletons.length).toBeGreaterThan(0);
});
