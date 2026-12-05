/** @jest-environment jsdom */
// #1920: on web, FieldOps Modal overlays (AppDrawer and BottomSheet) must close
// immediately without react-native-web's 250 ms ModalAnimation/ModalFocusTrap
// exit window and must never steal focus from a newly focused destination or
// pull focus back to the opener after navigation (WCAG 2.2 SC 2.1.1, 2.1.2, 2.4.3).
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";

import { BottomSheet } from "../../apps/fieldops/src/components/BottomSheet";
import { AR_STRINGS, EN_STRINGS } from "../../apps/fieldops/src/i18n";
import { getTokensForTheme } from "../../apps/fieldops/src/mobile-theme";
import { ThemeProvider } from "../../apps/fieldops/src/mobile-theme-context";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  localeDirectionDefault,
  type MobileV2LocaleCode,
} from "../../apps/fieldops/src/mobile-v2-display-prefs";
import type { MobileV2NavigationSection } from "../../apps/fieldops/src/mobile-v2-navigation";
import { AppDrawer } from "../../apps/fieldops/src/mobile-v2-shell";
import { MobileV2ThemeProvider } from "../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_THEMES } from "../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => {
  const web = jest.requireActual("react-native-web");
  return {
    ...web,
    Platform: { ...web.Platform },
  };
}, { virtual: true });
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}), { virtual: true });
jest.mock("react-native-svg", () => {
  const Stub = () => null;
  return {
    __esModule: true,
    default: Stub,
    Circle: Stub,
    Defs: Stub,
    G: Stub,
    Path: Stub,
    Pattern: Stub,
    Rect: Stub,
    Text: Stub,
  };
}, { virtual: true });

type NativeMock = {
  Platform: { OS: string };
  TextInput: React.ComponentType<{
    testID?: string;
    value?: string;
    onChangeText?: (value: string) => void;
    onSubmitEditing?: (event: { nativeEvent?: { text?: string } }) => void;
    accessibilityLabel?: string;
  }>;
};

const { Platform, TextInput } = jest.requireMock("react-native") as NativeMock;

const storage = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

const NAV_SECTIONS: ReadonlyArray<MobileV2NavigationSection> = [
  {
    id: "work",
    label: "Work",
    items: [
      {
        id: "mobile-tasks",
        label: "Tasks",
        href: "/mobile/tasks",
        capability: "tasks.read",
        icon: null,
        defaultHome: true,
        roles: null,
        disabledReason: null,
      },
      {
        id: "mobile-pickups",
        label: "Pickups",
        href: "/mobile/pickups",
        capability: "tasks.read",
        icon: null,
        defaultHome: false,
        roles: null,
        disabledReason: null,
      },
    ],
  },
];

function DrawerHarness(props: {
  readonly locale?: MobileV2LocaleCode;
  readonly onSubmitBarcode?: (barcode: string) => void;
  readonly onCloseSpy?: () => void;
}): React.ReactElement {
  const locale = props.locale ?? "en-SA";
  const [open, setOpen] = React.useState(false);
  const [routeId, setRouteId] = React.useState("mobile-tasks");
  const [scanValue, setScanValue] = React.useState("");

  return (
    <MobileV2ThemeProvider
      storage={storage}
      initialPrefs={{
        ...MOBILE_V2_DEFAULT_DISPLAY_PREFS,
        locale,
        direction: localeDirectionDefault(locale),
      }}
    >
      <button type="button" onClick={() => setOpen(true)}>
        {EN_STRINGS.shell.openMenu}
      </button>
      {routeId === "mobile-pickups" ? (
        <TextInput
          testID="mobile-v2-stop-scan-scanner-input"
          accessibilityLabel="Scanner input"
          value={scanValue}
          onChangeText={setScanValue}
          onSubmitEditing={(event) => {
            const submitted = event.nativeEvent?.text ?? scanValue;
            props.onSubmitBarcode?.(submitted);
          }}
        />
      ) : null}
      <AppDrawer
        theme={MOBILE_V2_THEMES.hivis}
        visible={open}
        onClose={() => {
          props.onCloseSpy?.();
          setOpen(false);
        }}
        identity={{ name: "Synthetic Driver", employeeId: "DRV-0001" }}
        availableRoles={["driver"]}
        activeRole="driver"
        onSelectRole={() => setOpen(false)}
        allSections={NAV_SECTIONS}
        capabilities={["tasks.read"]}
        onSelectItem={(item) => {
          setOpen(false);
          setRouteId(item.id);
        }}
        onSignOut={() => setOpen(false)}
      />
    </MobileV2ThemeProvider>
  );
}

function SheetHarness(props: {
  readonly dismissOnBackdrop?: boolean;
  readonly onDismissSpy?: () => void;
  readonly autoFocusInputOnClose?: boolean;
}): React.ReactElement {
  const [visible, setVisible] = React.useState(false);
  const [closedOnce, setClosedOnce] = React.useState(false);
  const themeValue = React.useMemo(
    () => ({
      tokens: getTokensForTheme("light"),
      appliedTheme: "light" as const,
      mode: "light" as const,
      setMode: () => undefined,
    }),
    [],
  );

  return (
    <ThemeProvider value={themeValue}>
      <button type="button" onClick={() => setVisible(true)}>
        Open sheet
      </button>
      <input aria-label="External field" type="text" />
      {props.autoFocusInputOnClose && closedOnce && !visible ? (
        <input aria-label="Post-close destination" autoFocus type="text" />
      ) : null}
      <BottomSheet
        visible={visible}
        title="Confirm pickup"
        dismissOnBackdrop={props.dismissOnBackdrop}
        onDismiss={() => {
          props.onDismissSpy?.();
          setClosedOnce(true);
          setVisible(false);
        }}
      >
        <button
          type="button"
          onClick={() => {
            setClosedOnce(true);
            setVisible(false);
          }}
        >
          Proceed
        </button>
      </BottomSheet>
    </ThemeProvider>
  );
}

afterEach(() => {
  Platform.OS = "web";
  document.documentElement.dir = "";
  document.documentElement.lang = "";
});

describe("AppDrawer web modal focus and close (#1920)", () => {
  test("selecting a navigation item tears down immediately without trapping scanner focus or pulling focus back to Open menu", () => {
    const onSubmitBarcode = jest.fn();
    render(<DrawerHarness onSubmitBarcode={onSubmitBarcode} />);

    const opener = screen.getByRole("button", { name: EN_STRINGS.shell.openMenu });
    opener.focus();
    fireEvent.click(opener);

    const dialog = screen.getByRole("dialog", { name: EN_STRINGS.shell.menuToggle });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog.contains(document.activeElement)).toBe(true);

    fireEvent.click(screen.getByRole("link", { name: "Pickups" }));

    // Overlay unmounts synchronously on close — zero 250 ms exit focus trap.
    expect(screen.queryByRole("dialog")).toBeNull();
    // Focus is not pulled back to Open menu after navigating to a new destination.
    expect(document.activeElement).not.toBe(opener);

    // Immediately focusing and submitting into the handheld scanner input succeeds.
    const scanner = screen.getByTestId("mobile-v2-stop-scan-scanner-input") as HTMLInputElement;
    scanner.focus();
    expect(document.activeElement).toBe(scanner);
    scanner.value = "MX-PKP-1920";
    fireEvent.keyDown(scanner, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(document.activeElement).toBe(scanner);
    expect(onSubmitBarcode).toHaveBeenCalledWith("MX-PKP-1920");
  });

  test("Escape and scrim close dismiss the drawer immediately, trap Tab while open, and restore focus to Open menu", () => {
    const onCloseSpy = jest.fn();
    render(<DrawerHarness onCloseSpy={onCloseSpy} />);

    const opener = screen.getByRole("button", { name: EN_STRINGS.shell.openMenu });
    opener.focus();
    fireEvent.click(opener);

    const firstLink = screen.getByRole("link", { name: "Tasks" });
    const signOut = screen.getByRole("button", { name: EN_STRINGS.more.signOut });
    expect(document.activeElement).toBe(firstLink);

    // Tab wraps within the drawer panel while visible.
    signOut.focus();
    fireEvent.keyDown(signOut, { key: "Tab" });
    expect(document.activeElement).toBe(firstLink);
    fireEvent.keyDown(firstLink, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(signOut);

    // Escape closes immediately and restores focus to the opener.
    fireEvent.keyDown(firstLink, { key: "Escape" });
    expect(onCloseSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);

    // Reopen and dismiss via scrim click.
    fireEvent.click(opener);
    fireEvent.click(screen.getByLabelText(EN_STRINGS.shell.closeMenu));
    expect(onCloseSpy).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  test("exposes localized dialog name and RTL direction in Arabic on web", () => {
    const view = render(<DrawerHarness locale="ar-SA" />);
    fireEvent.click(screen.getByRole("button", { name: EN_STRINGS.shell.openMenu }));

    const dialog = screen.getByRole("dialog", { name: AR_STRINGS.shell.menuToggle });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(view.container.querySelector("[dir='rtl']")).toBeTruthy();
  });
});

describe("BottomSheet web modal focus and close (#1920)", () => {
  test("closes immediately on Escape and backdrop without trapping subsequent input focus", () => {
    const onDismissSpy = jest.fn();
    render(<SheetHarness onDismissSpy={onDismissSpy} />);

    const opener = screen.getByRole("button", { name: "Open sheet" });
    const externalField = screen.getByLabelText("External field");
    opener.focus();
    fireEvent.click(opener);

    const dialog = screen.getByRole("dialog", { name: "Confirm pickup" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Escape dismisses immediately and restores focus to opener.
    fireEvent.keyDown(screen.getByRole("button", { name: "Proceed" }), { key: "Escape" });
    expect(onDismissSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);

    // Focusing an outside input immediately after close is never trapped.
    externalField.focus();
    expect(document.activeElement).toBe(externalField);

    // Backdrop dismissal also closes immediately when enabled.
    opener.focus();
    fireEvent.click(opener);
    fireEvent.click(screen.getByTestId("bottom-sheet-backdrop"));
    expect(onDismissSpy).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  test("respects dismissOnBackdrop=false while preserving Escape and never steals focus from a post-close autoFocus destination", () => {
    const onDismissSpy = jest.fn();
    render(<SheetHarness dismissOnBackdrop={false} onDismissSpy={onDismissSpy} autoFocusInputOnClose />);

    const opener = screen.getByRole("button", { name: "Open sheet" });
    opener.focus();
    fireEvent.click(opener);

    // Locked backdrop ignores click while Escape still closes.
    fireEvent.click(screen.getByTestId("bottom-sheet-backdrop"));
    expect(onDismissSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Confirm pickup" })).toBeTruthy();

    fireEvent.keyDown(screen.getByRole("button", { name: "Proceed" }), { key: "Escape" });
    expect(onDismissSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText("Post-close destination"));
    expect(document.activeElement).not.toBe(opener);

    // Reopen and close via an in-sheet action while a newly mounted input claims autoFocus.
    opener.focus();
    fireEvent.click(opener);
    fireEvent.click(screen.getByRole("button", { name: "Proceed" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    const postCloseInput = screen.getByLabelText("Post-close destination");
    expect(document.activeElement).toBe(postCloseInput);
    expect(document.activeElement).not.toBe(opener);
  });
});
