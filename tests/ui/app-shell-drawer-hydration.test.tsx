import * as React from "react";
import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import { AppShell } from "../../packages/ui/src/app-shell";
import {
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownTrigger,
} from "../../packages/ui/src/dropdown";
import {
  Modal,
  ModalContent,
  ModalTitle,
  ModalTrigger,
} from "../../packages/ui/src/modal";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "../../packages/ui/src/tabs";

jest.mock("next/navigation", () => ({
  usePathname: () => "/tracking",
}));

const userLabel = "sender@example.invalid";

function buildPortalShell() {
  return (
    <AppShell
      appKey="portal"
      appName="Portal"
      accountMenu={{
        label: userLabel,
        content: (
          <div>
            <a href="/auth/sign-out" data-testid="ui-context-strip-sign-out">
              Sign out
            </a>
          </div>
        ),
      }}
      sidebar={<nav aria-label="Primary">Sidebar navigation</nav>}
    >
      <section data-testid="tracking-page">Tracking content</section>
    </AppShell>
  );
}

async function hydrateElement(element: React.ReactElement) {
  const container = document.createElement("div");
  container.innerHTML = renderToString(element);
  document.body.append(container);
  const recoverableErrors: unknown[] = [];

  let root: Root | undefined;
  const hydrate = async () => {
    await act(async () => {
      root = hydrateRoot(container, element, {
        onRecoverableError: (error) => {
          recoverableErrors.push(error);
        },
      });
    });
  };

  const cleanup = async () => {
    await act(async () => {
      root?.unmount();
    });
    container.remove();
  };

  return { container, recoverableErrors, hydrate, cleanup };
}

describe.each([
  { locale: "en", dir: "ltr" },
  { locale: "ar", dir: "rtl" },
])("AppShell SSR-to-hydration drawer triggers ($locale / $dir)", ({ locale, dir }) => {
  const previousLocale = process.env.NEXT_PUBLIC_LOCALE;
  const previousLang = document.documentElement.getAttribute("lang");
  const previousDir = document.documentElement.getAttribute("dir");

  beforeEach(() => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    document.documentElement.setAttribute("lang", locale);
    document.documentElement.setAttribute("dir", dir);
  });

  afterEach(() => {
    if (previousLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
    else process.env.NEXT_PUBLIC_LOCALE = previousLocale;

    if (previousLang === null) document.documentElement.removeAttribute("lang");
    else document.documentElement.setAttribute("lang", previousLang);

    if (previousDir === null) document.documentElement.removeAttribute("dir");
    else document.documentElement.setAttribute("dir", previousDir);
  });

  test("guards drawer and shell triggers in static SSR markup without opacity dimming", () => {
    const markup = renderToStaticMarkup(buildPortalShell());
    const parsed = new DOMParser().parseFromString(markup, "text/html");

    for (const testId of [
      "portal-app-shell-account-open",
      "portal-app-shell-mobile-open",
      "portal-app-shell-sidebar-toggle-main",
      "portal-app-shell-layout-toggle-main",
    ]) {
      const button = parsed.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
      expect(button).not.toBeNull();
      expect(button?.hasAttribute("disabled")).toBe(true);
      expect(button?.getAttribute("aria-busy")).toBe("true");
      expect(button?.className).toContain("disabled:opacity-100");
    }
  });

  test("enables triggers after hydration and opens account and mobile drawers cleanly", async () => {
    const user = userEvent.setup();
    const { container, recoverableErrors, hydrate, cleanup } = await hydrateElement(
      buildPortalShell()
    );

    try {
      const ssrAccountTrigger = container.querySelector<HTMLButtonElement>(
        '[data-testid="portal-app-shell-account-open"]'
      );
      const ssrMobileTrigger = container.querySelector<HTMLButtonElement>(
        '[data-testid="portal-app-shell-mobile-open"]'
      );
      expect(ssrAccountTrigger).toBeDisabled();
      expect(ssrAccountTrigger).toHaveAttribute("aria-busy", "true");
      expect(ssrMobileTrigger).toBeDisabled();
      expect(ssrMobileTrigger).toHaveAttribute("aria-busy", "true");

      await hydrate();
      expect(recoverableErrors).toEqual([]);

      const accountTrigger = screen.getByTestId("portal-app-shell-account-open");
      const mobileTrigger = screen.getByTestId("portal-app-shell-mobile-open");
      const sidebarToggle = screen.getByTestId("portal-app-shell-sidebar-toggle-main");
      const layoutToggle = screen.getByTestId("portal-app-shell-layout-toggle-main");

      for (const control of [accountTrigger, mobileTrigger, sidebarToggle, layoutToggle]) {
        expect(control).toBeEnabled();
        expect(control).not.toHaveAttribute("aria-busy");
      }

      await user.click(accountTrigger);
      const accountMenu = screen.getByTestId("portal-app-shell-account-menu");
      expect(accountMenu).toBeVisible();
      expect(within(accountMenu).getByTestId("ui-context-strip-sign-out")).toBeVisible();

      await user.keyboard("{Escape}");
      expect(screen.queryByTestId("portal-app-shell-account-menu")).toBeNull();

      await user.click(mobileTrigger);
      const mobileClose = screen.getByTestId("portal-app-shell-mobile-close");
      expect(mobileClose).toBeVisible();
      await user.click(mobileClose);
      expect(screen.queryByTestId("portal-app-shell-mobile-close")).toBeNull();
    } finally {
      await cleanup();
    }
  });
});

describe("Sibling Radix trigger wrappers guard pre-hydration clicks", () => {
  test("ModalTrigger, DropdownTrigger, and TabsTrigger stay disabled during SSR and activate after hydration", async () => {
    const user = userEvent.setup();
    const ui = (
      <div>
        <Modal>
          <ModalTrigger asChild>
            <button type="button" disabled={false} data-testid="modal-open">
              Open modal
            </button>
          </ModalTrigger>
          <ModalContent aria-describedby={undefined} data-testid="modal-panel">
            <ModalTitle>Details</ModalTitle>
          </ModalContent>
        </Modal>

        <Modal>
          <ModalTrigger asChild>
            <button type="button" disabled={true} data-testid="modal-locked">
              Locked modal
            </button>
          </ModalTrigger>
          <ModalContent aria-describedby={undefined}>
            <ModalTitle>Locked</ModalTitle>
          </ModalContent>
        </Modal>

        <Dropdown>
          <DropdownTrigger asChild>
            <button type="button" disabled={false} data-testid="dropdown-open">
              Open menu
            </button>
          </DropdownTrigger>
          <DropdownContent data-testid="dropdown-panel">
            <DropdownItem>First item</DropdownItem>
          </DropdownContent>
        </Dropdown>

        <Tabs defaultValue="alpha">
          <TabsList>
            <TabsTrigger value="alpha" data-testid="tab-alpha">
              Alpha
            </TabsTrigger>
            <TabsTrigger value="beta" data-testid="tab-beta">
              Beta
            </TabsTrigger>
          </TabsList>
          <TabsContent value="alpha">Alpha panel</TabsContent>
          <TabsContent value="beta">Beta panel</TabsContent>
        </Tabs>
      </div>
    );

    const { container, recoverableErrors, hydrate, cleanup } = await hydrateElement(ui);

    try {
      for (const testId of [
        "modal-open",
        "modal-locked",
        "dropdown-open",
        "tab-alpha",
        "tab-beta",
      ]) {
        const trigger = container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
        expect(trigger).toBeDisabled();
        expect(trigger).toHaveAttribute("aria-busy", "true");
      }

      await hydrate();
      expect(recoverableErrors).toEqual([]);

      const modalOpen = screen.getByTestId("modal-open");
      const modalLocked = screen.getByTestId("modal-locked");
      const dropdownOpen = screen.getByTestId("dropdown-open");
      const tabBeta = screen.getByTestId("tab-beta");

      expect(modalOpen).toBeEnabled();
      expect(modalOpen).not.toHaveAttribute("aria-busy");
      expect(modalLocked).toBeDisabled();
      expect(modalLocked).not.toHaveAttribute("aria-busy");
      expect(dropdownOpen).toBeEnabled();
      expect(dropdownOpen).not.toHaveAttribute("aria-busy");
      expect(tabBeta).toBeEnabled();
      expect(tabBeta).not.toHaveAttribute("aria-busy");

      await user.click(modalOpen);
      expect(screen.getByTestId("modal-panel")).toBeVisible();
      await user.keyboard("{Escape}");
      expect(screen.queryByTestId("modal-panel")).toBeNull();

      await user.click(dropdownOpen);
      expect(await screen.findByTestId("dropdown-panel")).toBeVisible();
      await user.keyboard("{Escape}");
      expect(screen.queryByTestId("dropdown-panel")).toBeNull();

      await user.click(tabBeta);
      expect(screen.getByText("Beta panel")).toBeVisible();
    } finally {
      await cleanup();
    }
  });
});
