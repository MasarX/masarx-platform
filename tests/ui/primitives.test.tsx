import { render, screen } from "@testing-library/react";
import { renderWithIntl } from "./test-utils";
import { Badge } from "../../packages/ui/src/badge";
import { Button } from "../../packages/ui/src/button";
import { ContextStrip } from "../../packages/ui/src/context-strip";
import { ErrorState } from "../../packages/ui/src/error-state";
import { Section } from "../../packages/ui/src/section";
import { Skeleton } from "../../packages/ui/src/skeleton";
import { ThemeProvider } from "../../packages/ui/src/theme";
import { ThemeToggle } from "../../packages/ui/src/theme-toggle";

test("button shows loading state with aria-busy", () => {
  render(<Button loading>Save</Button>);
  const button = screen.getByRole("button", { name: "Save" });
  expect(button).toHaveAttribute("aria-busy", "true");
});

test("button loading spinner only spins when motion is allowed", () => {
  render(<Button loading>Save</Button>);
  const button = screen.getByRole("button", { name: "Save" });
  const spinner = button.querySelector("span");
  expect(spinner).toHaveClass("motion-safe:animate-spin");
  expect(spinner).not.toHaveClass("animate-spin");
  expect(button).toHaveAttribute("aria-busy", "true");
  expect(button).toBeDisabled();
  expect(button).toHaveClass(
    "disabled:cursor-not-allowed",
    "disabled:opacity-50",
    "disabled:shadow-none",
    "disabled:hover:bg-ui-accent"
  );
});

test.each([
  [
    "solid",
    ["disabled:cursor-not-allowed", "disabled:opacity-50", "disabled:shadow-none", "disabled:hover:bg-ui-accent"],
  ],
  [
    "soft",
    ["disabled:cursor-not-allowed", "disabled:opacity-50", "disabled:hover:bg-ui-accent-soft/50"],
  ],
  [
    "ghost",
    [
      "disabled:cursor-not-allowed",
      "disabled:opacity-50",
      "disabled:hover:bg-transparent",
      "disabled:hover:text-ui-muted",
    ],
  ],
] as const)("button %s variant applies disabled styling and neutralizes hover", (variant, expectedClasses) => {
  render(
    <Button variant={variant} disabled>
      Action
    </Button>
  );
  const button = screen.getByRole("button", { name: "Action" });
  expect(button).toBeDisabled();
  expect(button).toHaveClass(...expectedClasses);
});

test("button asChild keeps link hover classes without disabling enabled links", () => {
  render(
    <Button asChild variant="solid">
      <a href="/shipments">Open shipments</a>
    </Button>
  );
  const link = screen.getByRole("link", { name: "Open shipments" });
  expect(link).toHaveClass("hover:bg-ui-accent-hover", "disabled:opacity-50");
  expect(link).not.toHaveAttribute("disabled");
});

test("badge renders accent tone", () => {
  render(<Badge tone="accent">New</Badge>);
  const badge = screen.getByText("New");
  expect(badge).toHaveClass("bg-ui-accent-soft");
});

test("skeleton renders default size classes", () => {
  const { container } = render(<Skeleton />);
  const skeleton = container.firstElementChild;
  expect(skeleton).toHaveClass("h-4");
  expect(skeleton).toHaveClass("w-full");
});

test("theme toggle renders select control", () => {
  render(
    <ThemeProvider>
      <ThemeToggle />
    </ThemeProvider>
  );
  const control = screen.getByLabelText("Theme");
  expect(control).toBeInTheDocument();
  expect(control.closest("[data-theme-toggle]")).not.toBeNull();
});

test("context strip renders metadata badges", () => {
  renderWithIntl(
    <ContextStrip
      userLabel="lpnoiwlvqmryinlkzgwwiosw@example.invalid"
      orgLabel="Demo Org"
      scopeLabel="platform:demo"
      capabilityCount={4}
    />
  );
  expect(screen.getByText("Signed in")).toBeInTheDocument();
  expect(screen.getByText("Demo Org")).toBeInTheDocument();
});

test("error state renders action button", () => {
  render(
    <ErrorState
      title="Something went wrong"
      description="Retry the request."
      actionLabel="Retry"
      onAction={() => {}}
    />
  );
  expect(screen.getByText("Something went wrong")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();    
});

test("section renders collapsible header when enabled", () => {
  render(
    <Section title="Profile details" description="Identity context" collapsible collapseKey="profile-details">
      <div>Section body</div>
    </Section>
  );
  const summary = screen.getByText("Profile details").closest("summary");
  const controlledId = summary?.getAttribute("aria-controls");
  expect(controlledId).toBeTruthy();
  expect(document.getElementById(controlledId ?? "")).not.toBeNull();
  expect(summary).toBeInTheDocument();
  expect(screen.getByText("Section body")).toBeInTheDocument();
});
