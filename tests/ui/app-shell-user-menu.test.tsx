import * as React from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AppShell } from "../../packages/ui/src/app-shell";

jest.mock("next/navigation", () => ({
  usePathname: () => "/resources/shipments",
}));

const catalogs: Record<string, { title: string; open: string; close: string }> = {
  en: require("../../packages/config/messages/en.json").ui.appShell.userMenu,
  ar: require("../../packages/config/messages/ar.json").ui.appShell.userMenu,
};
const userLabel = "sender@example.invalid";

describe.each(["en", "ar"])("shared shell user menu (%s)", (locale) => {
  const copy = catalogs[locale];
  const previousLocale = process.env.NEXT_PUBLIC_LOCALE;
  beforeEach(() => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
  });
  afterEach(() => {
    if (previousLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
    else process.env.NEXT_PUBLIC_LOCALE = previousLocale;
  });

  test("keeps access details in the toolbar menu and the page first after the toolbar", async () => {
    const user = userEvent.setup();
    render(
      <AppShell
        appName="Portal"
        appKey="portal"
        accountMenu={{ label: userLabel, content: <p>Access details</p> }}
      >
        <section data-testid="page">Page</section>
      </AppShell>
    );

    const main = screen.getByRole("main");
    const [toolbar, scrollRegion] = Array.from(main.children);
    expect(scrollRegion.firstElementChild).toBe(screen.getByTestId("page"));
    expect(screen.queryByText("Access details")).toBeNull();

    const trigger = within(toolbar as HTMLElement).getByRole("button", {
      name: copy.open.replace("{user}", userLabel),
    });
    expect(trigger.querySelector('[data-evidence-mask="context-identity"]')).toHaveTextContent(userLabel);

    for (let step = 0; step < 30 && document.activeElement !== trigger; step += 1) {
      await user.tab();
    }
    expect(trigger).toHaveFocus();
    await user.keyboard("{Enter}");
    const menu = screen.getByRole("dialog", { name: copy.title });
    expect(within(menu).getByText("Access details")).toBeInTheDocument();
    expect(within(menu).getByRole("button", { name: copy.close })).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trigger).toHaveFocus();
  });

  test("names the trigger by the menu title when no signed-in label exists", () => {
    render(
      <AppShell appName="Portal" appKey="portal" accountMenu={{ content: <p>Access details</p> }}>
        <section>Page</section>
      </AppShell>
    );

    const trigger = screen.getByTestId("portal-app-shell-account-open");
    expect(trigger).toHaveAccessibleName(copy.title);
    expect(trigger).toHaveTextContent(copy.title);
    expect(trigger.querySelector("[data-evidence-mask]")).toBeNull();
  });
});

test("a signed-out shell renders no user menu trigger", () => {
  render(
    <AppShell appName="Portal" appKey="portal" userId={null} accountMenu={null}>
      <section>Page</section>
    </AppShell>
  );
  expect(screen.queryByTestId("portal-app-shell-account-open")).toBeNull();
});

test("a signed-out shell clears form drafts and a signed-in shell keeps them", () => {
  const key = "masarx:form-draft:v1:test";
  window.sessionStorage.setItem(key, "{}");
  const { unmount } = render(
    <AppShell appName="Portal" userId="user-1">
      <section>Page</section>
    </AppShell>
  );
  expect(window.sessionStorage.getItem(key)).toBe("{}");
  unmount();

  render(
    <AppShell appName="Portal" userId={null}>
      <section>Page</section>
    </AppShell>
  );
  expect(window.sessionStorage.getItem(key)).toBeNull();
});
