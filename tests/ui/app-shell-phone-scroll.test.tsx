import { render, screen } from "@testing-library/react";
import { AppShell } from "../../packages/ui/src/app-shell";

jest.mock("next/navigation", () => ({
  usePathname: () => "/",
}));

// #433: below lg the document scrolls, panel padding shrinks and an empty toolbar is hidden.
// Rendered layout is checked in tests/e2e/portal-phone-scroll.spec.ts; these guard the classes.
function renderShell() {
  const view = render(
    <AppShell appName="Portal" appKey="portal">
      <div>Child content</div>
    </AppShell>
  );
  const classes = (node: Element | null) => (node?.getAttribute("class") ?? "").split(/\s+/);
  return { root: classes(view.container.firstElementChild), classes };
}

test("only the lg frame clips the shell; phones scroll the document", () => {
  const { root, classes } = renderShell();
  expect(root).toEqual(expect.arrayContaining(["min-h-screen", "lg:h-screen", "lg:overflow-hidden"]));
  expect(root).not.toContain("h-screen");
  expect(root).not.toContain("overflow-hidden");

  const content = classes(screen.getByTestId("portal-app-shell-content"));
  expect(content).toEqual(expect.arrayContaining(["overflow-x-clip", "lg:overflow-y-auto"]));
  expect(content).not.toContain("overflow-y-auto");
  expect(screen.getByTestId("portal-app-shell-content")).toHaveTextContent("Child content");
});

test("phone padding is smaller and main is not a nested panel", () => {
  const { classes } = renderShell();
  const main = classes(screen.getByRole("main"));
  expect(main).toEqual(expect.arrayContaining(["sm:p-6", "sm:bg-ui-surface", "lg:p-10"]));
  expect(main).not.toContain("p-6");
  expect(main).not.toContain("bg-ui-surface");
});

test("the toolbar is hidden unless it holds breadcrumbs or desktop toggles", () => {
  const { classes } = renderShell();
  const toolbar = classes(screen.getByTestId("portal-app-shell-toolbar"));
  expect(toolbar).toEqual(expect.arrayContaining(["hidden", "has-[nav]:flex"]));
  expect(toolbar).not.toContain("flex");
});
