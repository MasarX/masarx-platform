// #2241: each layout-switch button's accessible name starts with its visible text (label in name), in English and
// Arabic, so speech-input users can say what they see and screen-reader users hear the visible label first.
import { fireEvent, render, screen } from "@testing-library/react";
import { AppShell } from "../../packages/ui/src/app-shell";
import { createUiTranslator } from "../../packages/ui/src/i18n";

let mockLocale = "en";
jest.mock("next/navigation", () => ({ usePathname: () => "/tracking" }));
jest.mock("@masarx/config", () => ({
  ...jest.requireActual("@masarx/config"),
  getPublicConfig: () => ({ locale: mockLocale }),
}));

beforeEach(() => {
  localStorage.clear();
});

function accessibleName(button: HTMLElement) {
  let found = "";
  screen.getByRole("button", {
    name: (name, element) => {
      if (element !== button) return false;
      found = name;
      return true;
    },
  });
  return found;
}

test.each(["en", "ar"])(
  "each layout-switch name starts with its visible text (%s)",
  (locale) => {
    mockLocale = locale;
    const shell = createUiTranslator("ui.appShell", { locale });
    render(
      <AppShell appName="Portal" appKey="portal" layout="contained">
        <div>Page</div>
      </AppShell>,
    );

    const seen: string[] = [];
    for (let step = 0; step < 2; step += 1) {
      const button = screen.getByTestId("portal-app-shell-layout-toggle-main");
      expect(button).toBeEnabled();
      const visible = (button.textContent ?? "").replace(/\s+/g, " ").trim();
      expect(visible).not.toBe("");
      const name = accessibleName(button);
      expect(name.slice(0, visible.length)).toBe(visible);
      expect(name).not.toBe(visible);
      seen.push(visible);
      fireEvent.click(button);
    }

    // Both states were checked: the switch shows each visible label once.
    expect(seen).toEqual([
      shell("layoutFullLabel"),
      shell("layoutContainedLabel"),
    ]);
  },
);
