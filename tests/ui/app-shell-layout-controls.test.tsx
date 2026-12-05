// #430: the shared shell renders one Collapse and one Full width control, not a second copy in the sidebar header.
import { render, screen } from "@testing-library/react";
import { AppShell } from "../../packages/ui/src/app-shell";
import { createUiTranslator } from "../../packages/ui/src/i18n";

let mockLocale = "en";
jest.mock("next/navigation", () => ({ usePathname: () => "/tracking" }));
jest.mock("@masarx/config", () => ({
  ...jest.requireActual("@masarx/config"),
  getPublicConfig: () => ({ locale: mockLocale }),
}));

test.each(["en", "ar"])("renders each layout control once (%s)", (locale) => {
  mockLocale = locale;
  const nav = createUiTranslator("ui.navigation", { locale });
  const shell = createUiTranslator("ui.appShell", { locale });
  render(
    <AppShell appName="Portal" appKey="portal" layout="contained">
      <div>Page</div>
    </AppShell>
  );

  expect(screen.getAllByRole("button", { name: nav("collapseAria") })).toHaveLength(1);
  expect(screen.getAllByRole("button", { name: shell("layoutFullAria") })).toHaveLength(1);
  // The kept pair is the page-toolbar pair, which stays reachable when the sidebar collapses.
  expect(screen.getByTestId("portal-app-shell-sidebar-toggle-main")).toBeInTheDocument();
  expect(screen.getByTestId("portal-app-shell-layout-toggle-main")).toBeInTheDocument();
});

test("Arabic control names come from the Arabic catalog", () => {
  const en = createUiTranslator("ui.navigation", { locale: "en" });
  const ar = createUiTranslator("ui.navigation", { locale: "ar" });
  expect(ar("collapseAria")).not.toBe(en("collapseAria"));
});
