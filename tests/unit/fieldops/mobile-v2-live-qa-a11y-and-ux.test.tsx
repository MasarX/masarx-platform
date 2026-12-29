/** @jest-environment jsdom */
// Regression tests for FieldOps live-QA WCAG 2.2 AA accessibility, missing
// navigation icons, pickup reference formatting, and mobile UX polish fixes.
import * as React from "react";
import { cleanup, render, screen } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import { AR_STRINGS, EN_STRINGS, resolveDirectionForLocale, resolveLocaleCode } from "../../../apps/fieldops/src/i18n";
import { normalizeMobileDisplayPolicy } from "../../../apps/fieldops/src/mobile-shell-display";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  type MobileV2LocaleCode,
} from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { MOBILE_V2_ICON_NAMES } from "../../../apps/fieldops/src/mobile-v2-icon-specs";
import {
  filterMobileV2Navigation,
  parseMobileV2NavigationPayload,
  resolveMobileV2NavigationIcon,
} from "../../../apps/fieldops/src/mobile-v2-navigation";
import { MobileV2PickupsScreen, resolveMobileV2PickupDisplayRef, type MobileV2Pickup } from "../../../apps/fieldops/src/mobile-v2-pickups-screen";
import { MobileV2PodHandoverCard, MobileV2PodHandoverSheet } from "../../../apps/fieldops/src/mobile-v2-pod-handover-card";
import { MobileV2ProfileScreen } from "../../../apps/fieldops/src/mobile-v2-profile-screen";
import { MobileV2ReturnsScreen } from "../../../apps/fieldops/src/mobile-v2-returns-screen";
import { MobileV2RoleSelectScreen } from "../../../apps/fieldops/src/mobile-v2-role-select-screen";
import { MobileV2RouteScreen } from "../../../apps/fieldops/src/mobile-v2-route-screen";
import { AppDrawer, BottomTabs, FxAppBar, ScreenShell } from "../../../apps/fieldops/src/mobile-v2-shell";
import { SignInScreen } from "../../../apps/fieldops/src/mobile-v2-sign-in-screen";
import { MobileV2StopScreen, type MobileV2StopDetail } from "../../../apps/fieldops/src/mobile-v2-stop-screen";
import { MobileV2SupervisorScreen, type MobileV2SupervisorItem } from "../../../apps/fieldops/src/mobile-v2-supervisor-screen";
import { MobileV2SyncQueueScreen } from "../../../apps/fieldops/src/mobile-v2-sync-queue-screen";
import { MobileV2TasksScreen } from "../../../apps/fieldops/src/mobile-v2-tasks-screen";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_SPACING, MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => {
  const web = jest.requireActual("react-native-web");
  return {
    ...web,
    Alert: { alert: jest.fn() },
    BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
    Linking: { canOpenURL: jest.fn(async () => true), openURL: jest.fn(async () => true) },
  };
});
jest.mock(
  require.resolve("react", {
    paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")],
  }),
  () => jest.requireActual("react"),
);
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock("expo-constants", () => ({ __esModule: true, default: { expoConfig: { version: "0.1.0" } } }), { virtual: true });
jest.mock("expo-status-bar", () => ({ StatusBar: () => null }), { virtual: true });
jest.mock("../../../apps/fieldops/src/mobile-reduced-motion", () => ({
  useReducedMotion: () => true,
}));
jest.mock("react-native-svg", () => {
  const web = jest.requireActual<{ unstable_createElement: (type: string, props: object) => unknown }>("react-native-web");
  const Shape = (props: object) => web.unstable_createElement("path", props);
  return {
    __esModule: true,
    default: (props: object) => web.unstable_createElement("svg", props),
    Circle: Shape,
    Defs: Shape,
    G: Shape,
    Path: Shape,
    Pattern: Shape,
    Rect: Shape,
    Text: Shape,
  };
});

const theme = MOBILE_V2_THEMES.light;
const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

function renderWithLocale(locale: MobileV2LocaleCode, child: React.ReactElement) {
  return render(
    React.createElement(MobileV2ThemeProvider, {
      storage,
      initialPrefs: {
        ...MOBILE_V2_DEFAULT_DISPLAY_PREFS,
        locale,
        direction: resolveDirectionForLocale(resolveLocaleCode(locale)),
      },
      children: child,
    }),
  );
}

/** Collect visible (non-aria-hidden) text inside an element, normalized like axe-core. */
function visibleLabelTokens(root: Element): string {
  const parts: string[] = [];
  function walk(node: Node): void {
    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as Element;
      if (el.getAttribute("aria-hidden") === "true") return;
      for (const child of Array.from(el.childNodes)) walk(child);
      return;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      const text = (node.textContent ?? "").trim();
      if (text.length > 0) parts.push(text);
    }
  }
  walk(root);
  return normalizeForLabelInName(parts.join(" "));
}

function normalizeForLabelInName(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u2066-\u2069\u200e\u200f]/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .toLowerCase();
}

function assertLabelInNameOnLabeledControls(container: HTMLElement): void {
  const controls = container.querySelectorAll<HTMLElement>(
    '[role="button"][aria-label], [role="link"][aria-label], [role="tab"][aria-label], [role="radio"][aria-label], button[aria-label], a[aria-label]',
  );
  for (const el of Array.from(controls)) {
    const visible = visibleLabelTokens(el);
    if (visible.length === 0) continue; // icon-only control
    const accName = normalizeForLabelInName(el.getAttribute("aria-label") ?? "");
    expect(accName).toContain(visible);
  }
}

afterEach(cleanup);

describe("P0-2: Role Select radio semantics emit aria-checked", () => {
  test("radio cards emit aria-checked true/false and no aria-selected", () => {
    renderWithLocale(
      "en-SA",
      React.createElement(MobileV2RoleSelectScreen, {
        theme,
        locale: "en-SA",
        availableRoles: [
          { id: "driver", icon: "truck", title: "Driver", sub: "Route deliveries" },
          { id: "rider", icon: "bike", title: "Rider", sub: "Express pickups" },
        ],
        selectedRoleId: "driver",
        employeeId: "EMP-101",
        displayName: "Tariq",
        onSelect: jest.fn(),
        onStart: jest.fn(),
      }),
    );

    const radios = screen.getAllByRole("radio");
    expect(radios).toHaveLength(2);
    expect(radios[0]?.getAttribute("aria-checked")).toBe("true");
    expect(radios[1]?.getAttribute("aria-checked")).toBe("false");
    expect(radios[0]?.getAttribute("aria-selected")).toBeNull();
    expect(radios[1]?.getAttribute("aria-selected")).toBeNull();
  });
});

describe("P0-3: Supervisor split-view queue uses valid ARIA attributes", () => {
  const queue: ReadonlyArray<MobileV2SupervisorItem> = [
    {
      id: "incident:1",
      kind: "incident",
      driver: "Driver One",
      ref: "INC-01",
      atMs: Date.now() - 120_000,
      detail: "Vehicle delay",
    },
    {
      id: "route:2",
      kind: "route_change",
      driver: "Driver Two",
      ref: "RUN-02",
      atMs: Date.now() - 240_000,
      detail: "Re-sequence request",
    },
  ];

  test("split-view queue buttons emit aria-current and never prohibited aria-selected", () => {
    const { container } = renderWithLocale(
      "en-SA",
      React.createElement(MobileV2SupervisorScreen, {
        theme,
        locale: "en-SA",
        timeZone: "Asia/Riyadh",
        supervisorName: "Supervisor One",
        queue,
        activeId: "incident:1",
        forceLayout: "split",
        onSelectItem: jest.fn(),
      }),
    );

    expect(container.querySelectorAll("[aria-selected]")).toHaveLength(0);
    const currentButtons = container.querySelectorAll('[role="button"][aria-current="true"]');
    expect(currentButtons).toHaveLength(1);
    expect(currentButtons[0]?.textContent).toContain("Driver One");
    assertLabelInNameOnLabeledControls(container);
  });
});

describe("P1-3 & P1-5 & P2-4: Navigation icons, drawer scrim role, supervisor tab label, and toast offset", () => {
  const SERVER_NAV_WITHOUT_TOOL_ICONS = {
    apps: {
      mobile: {
        sections: [
          {
            id: "tools",
            label: "Tools",
            items: [
              { id: "mobile-outbox", label: "Outbox", href: "/mobile/outbox", capability: "tasks.read" },
              { id: "mobile-scan", label: "Scan", href: "/mobile/scan", capability: "scan_events.write" },
              { id: "mobile-location", label: "Location", href: "/mobile/location", capability: "tasks.read" },
              { id: "mobile-diagnostics", label: "Diagnostics", href: "/mobile/diagnostics", capability: "tasks.read" },
              { id: "mobile-settlements", label: "Settlements", href: "/mobile/settlements", capability: "tasks.read" },
              { id: "mobile-more", label: "More", href: "/mobile/more", capability: "tasks.read", icon: "settings" },
              { id: "mobile-route", label: "Route", href: "/mobile/route", capability: "tasks.read", icon: "route" },
            ],
          },
          {
            id: "marketplace",
            label: "Marketplace",
            items: [
              { id: "mobile-marketplace-available", label: "Available work", href: "/mobile/resources/marketplace_requests", capability: "tasks.read" },
              { id: "mobile-marketplace-awards", label: "My awards", href: "/mobile/resources/marketplace_awards", capability: "tasks.read" },
            ],
          },
          {
            id: "v2-home",
            label: "Home",
            items: [
              { id: "mobile-tasks", label: "Tasks", href: "/mobile/tasks", capability: "tasks.read", icon: "list", default_home: true },
              { id: "mobile-rider-today", label: "Rider Home", href: "/mobile/rider-today", capability: "tasks.read", icon: "bike", roles: ["rider"] },
              { id: "mobile-supervisor-today", label: "Supervisor Home", href: "/mobile/supervisor-today", capability: "tasks.read", icon: "shield", roles: ["supervisor"] },
            ],
          },
          {
            id: "self_kyc",
            label: "My KYC",
            items: [
              { id: "mobile-self-kyc", label: "My KYC submissions", href: "/resources/driver_self_kyc", capability: "tasks.read" },
            ],
          },
        ],
      },
    },
  };

  test("maps all known server nav items without icons to valid MOBILE_V2_ICON_NAMES", () => {
    const sections = parseMobileV2NavigationPayload(SERVER_NAV_WITHOUT_TOOL_ICONS);
    const items = sections.flatMap((s) => s.items);
    const valid = new Set<string>(MOBILE_V2_ICON_NAMES);
    for (const item of items) {
      expect(item.icon).not.toBeNull();
      expect(valid.has(item.icon!)).toBe(true);
    }
    // Fallback for future unknown server items still resolves a valid icon.
    expect(valid.has(resolveMobileV2NavigationIcon({ id: "mobile-future", href: "/mobile/future", icon: null }))).toBe(true);
  });

  test("AppDrawer renders an SVG icon on every link and gives the backdrop scrim role=button", () => {
    const sections = parseMobileV2NavigationPayload(SERVER_NAV_WITHOUT_TOOL_ICONS);
    const { container } = renderWithLocale(
      "en-SA",
      React.createElement(AppDrawer, {
        theme,
        visible: true,
        onClose: jest.fn(),
        identity: { name: "Rider One", employeeId: "EMP-2" },
        availableRoles: ["rider"],
        activeRole: "rider",
        onSelectRole: jest.fn(),
        allSections: sections,
        capabilities: ["*"],
        onSelectItem: jest.fn(),
      }),
    );

    const links = screen.getAllByRole("link");
    expect(links.length).toBeGreaterThanOrEqual(8);
    for (const link of links) {
      // One leading icon + one trailing chevron = 2 SVGs (never a blank leading slot).
      expect(link.querySelectorAll("svg").length).toBeGreaterThanOrEqual(2);
    }

    const scrim = screen.getByRole("button", { name: EN_STRINGS.shell.closeMenu });
    expect(scrim).toBeTruthy();
    assertLabelInNameOnLabeledControls(container);
  });

  test("Rider and Supervisor bottom tabs render SVG icons for every tab and concise Supervisor Home label", () => {
    const sections = parseMobileV2NavigationPayload(SERVER_NAV_WITHOUT_TOOL_ICONS);
    const supervisorSections = filterMobileV2Navigation(sections, { activeRole: "supervisor", capabilities: ["*"] });
    const { container } = renderWithLocale(
      "en-SA",
      React.createElement(BottomTabs, {
        theme,
        visibleSections: supervisorSections,
        activeRole: "supervisor",
        activeItemId: "mobile-supervisor-today",
        badges: { "mobile-tasks": 4 },
        onPressTab: jest.fn(),
      }),
    );

    const tabs = screen.getAllByRole("tab");
    expect(tabs.length).toBe(5);
    for (const tab of tabs) {
      expect(tab.querySelectorAll("svg")).toHaveLength(1);
    }
    const supervisorTab = screen.getByRole("tab", { name: "Supervisor Home" });
    expect(visibleLabelTokens(supervisorTab)).toBe("home");
    assertLabelInNameOnLabeledControls(container);
  });

  test("ScreenShell offsets ToastHost below child AppBar when hideAppBar is true", () => {
    const { container } = renderWithLocale(
      "en-SA",
      React.createElement(ScreenShell, {
        title: "POD",
        hideAppBar: true,
        toast: { id: "err-1", message: "Could not save", kind: "danger" },
        onDismissToast: jest.fn(),
        children: React.createElement("div", null, "POD body"),
      }),
    );

    const alert = container.querySelector('[role="alert"]');
    const hostWrapper = alert?.parentElement as HTMLElement | null;
    expect(hostWrapper).not.toBeNull();
    expect(hostWrapper?.style.top).toBe(`${64 + MOBILE_V2_SPACING.lg}px`);
  });
});

describe("P2-2: Pickups card shows human-readable code instead of raw 36-char UUID", () => {
  const RAW_UUID = "5683113c-2f4f-4f53-bb0e-6aef9bb50fb4";
  const PICKUP_CODE = "PUF69A2DF9109B390E62";

  test("resolveMobileV2PickupDisplayRef prefers human code over UUID and truncates UUID-only fallback", () => {
    expect(resolveMobileV2PickupDisplayRef({ id: RAW_UUID, wb: PICKUP_CODE })).toBe(PICKUP_CODE);
    expect(resolveMobileV2PickupDisplayRef({ id: `pickup:${RAW_UUID}`, wb: PICKUP_CODE })).toBe(PICKUP_CODE);
    expect(resolveMobileV2PickupDisplayRef({ id: RAW_UUID, wb: RAW_UUID })).toBe("PU-568311");
    expect(resolveMobileV2PickupDisplayRef({ id: RAW_UUID, wb: "" })).toBe("PU-568311");
    expect(resolveMobileV2PickupDisplayRef({ id: "PCK-7741", wb: "WB-7741" })).toBe("PCK-7741");
  });

  test("MobileV2PickupsScreen renders human-readable code, never raw UUID, and passes Label in Name", () => {
    const pickups: ReadonlyArray<MobileV2Pickup> = [
      {
        id: RAW_UUID,
        wb: PICKUP_CODE,
        merchant: "Al Noor Pharmacy",
        address: "Olaya Rd",
        area: "Olaya",
        window: "10:00-12:00",
        expectedQty: 3,
        picked: 0,
        status: "pending",
        priority: "high",
        sealRequired: true,
      },
    ];
    for (const locale of ["en-SA", "ar-SA"] as const) {
      cleanup();
      const { container } = renderWithLocale(
        locale,
        React.createElement(MobileV2PickupsScreen, {
          theme,
          locale,
          pickups,
          query: "",
          onQueryChange: jest.fn(),
          tab: "pending",
          onTabChange: jest.fn(),
          onScanPress: jest.fn(),
          onOpenPickup: jest.fn(),
          onOpenMap: jest.fn(),
        }),
      );
      expect(container.textContent).toContain(PICKUP_CODE);
      expect(container.textContent).not.toContain(RAW_UUID);
      assertLabelInNameOnLabeledControls(container);
    }
  });
});

describe("P1-6 & P2-4: Label in Name, Sign-in branding casing, and Stop Detail DUE KPI alignment", () => {
  test("SignInScreen normalizes Fieldops -> FieldOps and passes Label in Name in EN and AR", async () => {
    const auth = {
      signInWithPassword: jest.fn(async () => ({ error: null })),
      signInWithOtp: jest.fn(async () => ({ error: null })),
      verifyOtp: jest.fn(async () => ({ error: null })),
    };
    for (const locale of ["en-SA", "ar-SA"] as const) {
      cleanup();
      const saved = new Map<string, string>([["mobile.v2.locale", locale]]);
      const { container } = render(
        React.createElement(SignInScreen, {
          appName: "Fieldops",
          client: { auth } as unknown as React.ComponentProps<typeof SignInScreen>["client"],
          methods: ["password", "magic_link"],
          driverSignupUrl: null,
          storage: {
            getItem: async (k: string) => saved.get(k) ?? null,
            setItem: async (k: string, v: string) => { saved.set(k, v); },
            removeItem: async (k: string) => { saved.delete(k); },
          },
          displayPolicy: normalizeMobileDisplayPolicy(null),
          onLocaleChange: jest.fn(),
        }),
      );
      await screen.findByText(locale === "ar-SA" ? AR_STRINGS.login.welcome : EN_STRINGS.login.welcome);
      expect(container.textContent).toContain("FieldOps 0.1.0");
      expect(container.textContent).not.toContain("Fieldops");
      assertLabelInNameOnLabeledControls(container);
    }
  });

  test("Tasks, Route, AppBar dropdown, Outbox, Returns, Profile, and Stop Detail satisfy Label in Name and DUE KPI fallback", () => {
    // 1. AppBar header dropdown with emoji
    const barView = renderWithLocale(
      "en-SA",
      React.createElement(FxAppBar, {
        theme,
        title: "Smart inbox",
        sub: "3 tasks · smart",
        titleEmoji: "⚡",
        titleDropdown: true,
        onMenu: jest.fn(),
        onTitlePress: jest.fn(),
      }),
    );
    assertLabelInNameOnLabeledControls(barView.container);
    cleanup();

    // 2. Tasks screen
    const tasksView = renderWithLocale(
      "en-SA",
      React.createElement(MobileV2TasksScreen, {
        theme,
        locale: "en-SA",
        query: "",
        onQueryChange: jest.fn(),
        onScanPress: jest.fn(),
        onTaskPress: jest.fn(),
        onFilterPress: jest.fn(),
        onGroupPress: jest.fn(),
        onSortPress: jest.fn(),
        groupLabel: "Urgency",
        sortLabel: "Smart",
        state: {
          kind: "ready",
          tasks: [
            {
              task_id: "t1",
              type: "delivery",
              title: "Al Noor Clinic",
              sub: "Olaya Rd",
              area: "Olaya",
              urgency: "now",
              tone: "danger",
              priority: 90,
              code: "MX-1001",
              meta: { sequence_order: 1, planned_window: "11:00" },
            },
          ],
        },
      }),
    );
    assertLabelInNameOnLabeledControls(tasksView.container);
    cleanup();

    // 3. Route screen
    const routeView = renderWithLocale(
      "en-SA",
      React.createElement(MobileV2RouteScreen, {
        theme,
        locale: "en-SA",
        activeView: { id: "route", name: "My route", emoji: "🛣", builtin: true },
        views: [],
        rows: [
          {
            id: "s1",
            seq: 1,
            customer: "Al Noor Clinic",
            address: "Olaya Rd",
            sla: "11:00",
            status: "current",
            cod: 120,
            codCurrency: "SAR",
            fragile: true,
            attempts: 1,
          },
        ],
        totalStops: 1,
        searchValue: "",
        density: "comfy",
        sortLabel: "Route order",
        groupLabel: "None",
        filterCount: 0,
        dirty: true,
        manifestSummary: {
          routeLabel: "RT-01",
          assignmentLabel: "Accepted",
          scanOutLabel: "0/1 scanned",
          departureLabel: "Waiting",
          readyForDeparture: false,
          departed: false,
        },
        onConfirmDeparture: jest.fn(),
        onOpenFilters: jest.fn(),
        onOpenGroup: jest.fn(),
        onOpenSort: jest.fn(),
        onToggleDensity: jest.fn(),
        onSaveView: jest.fn(),
        onSelectStop: jest.fn(),
      }),
    );
    assertLabelInNameOnLabeledControls(routeView.container);
    cleanup();

    // 4. Stop Detail screen with empty window -> renders em-dash and stretches KPI row
    const stop: MobileV2StopDetail = {
      id: "s1",
      seq: 1,
      stopCount: 3,
      customerInitials: "AN",
      customerName: "Al Noor Clinic",
      trackingCode: "MX-1001",
      stopType: "delivery",
      hazards: [],
      etaMinutes: 12,
      distanceKm: 2.4,
      window: "",
      addressLines: ["Olaya Rd"],
      parcels: [{ id: "p1", code: "PKG-01", status: "pending", description: "Standard · 1.2 kg" }],
      proofChecklist: [{ key: "photo", label: "Photo", status: "pending" }],
      timeline: [],
    };
    const stopView = renderWithLocale(
      "en-SA",
      React.createElement(MobileV2StopScreen, {
        theme,
        locale: "en-SA",
        stop,
        onParcelPress: jest.fn(),
        onProofPress: jest.fn(),
        onPodSubmit: jest.fn(),
        onFail: jest.fn(),
      }),
    );
    const dueLabel = screen.getByText(EN_STRINGS.stop.window);
    const dueCard = dueLabel.parentElement?.parentElement as HTMLElement | null;
    expect(dueCard?.textContent).toContain("—");
    expect((dueCard?.parentElement as HTMLElement | null)?.style.alignItems).toBe("stretch");
    assertLabelInNameOnLabeledControls(stopView.container);
    cleanup();

    // 5. Outbox, Returns, Profile
    const outboxView = renderWithLocale(
      "en-SA",
      React.createElement(MobileV2SyncQueueScreen, {
        theme,
        locale: "en-SA",
        timeZone: "Asia/Riyadh",
        queue: [],
        connectivity: "online",
        lastSyncMs: null,
        onFlushNow: jest.fn(),
      }),
    );
    assertLabelInNameOnLabeledControls(outboxView.container);
    cleanup();

    const returnsView = renderWithLocale(
      "en-SA",
      React.createElement(MobileV2ReturnsScreen, {
        theme,
        locale: "en-SA",
        failed: [],
        returned: [],
        codCollected: 250,
        currency: "SAR",
        onMarkReturned: jest.fn(),
        onScanPress: jest.fn(),
        onCashDropPress: jest.fn(),
      }),
    );
    assertLabelInNameOnLabeledControls(returnsView.container);
    cleanup();

    const profileView = renderWithLocale(
      "ar-SA",
      React.createElement(MobileV2ProfileScreen, {
        theme,
        locale: "ar-SA",
        role: "driver",
        identity: { employeeId: "EMP-1", name: "طارق", phone: "+966500000001", vehicle: "ABC 1234" },
        stats: { deliveredToday: 5 },
        documents: [{ id: "d1", icon: "id", label: "الهوية", sub: "سارية", status: "approved", expiryIso: null }],
        appStatus: { languageLabel: "العربية" },
        onEditProfile: jest.fn(),
        onOpenQr: jest.fn(),
        onOpenShift: jest.fn(),
        onSelectDocument: jest.fn(),
        onOpenVehicle: jest.fn(),
        onOpenLanguage: jest.fn(),
        onOpenHelp: jest.fn(),
        onOpenAbout: jest.fn(),
      }),
    );
    assertLabelInNameOnLabeledControls(profileView.container);
  });
});

describe("Residual #2: POD handover card Label in Name and sheet radio ARIA semantics", () => {
  const modes = [
    { value: "recipient", label: "Handing to the recipient", description: "The customer takes it" },
    { value: "reception", label: "Front desk", description: "Left with reception" },
  ] as const;

  test.each(["en-SA", "ar-SA"] as const)(
    "MobileV2PodHandoverCard exposes natural accessible name including the visible right action label (%s)",
    (locale) => {
      const strings = locale === "ar-SA" ? AR_STRINGS : EN_STRINGS;
      for (const selected of ["recipient", null] as const) {
        cleanup();
        const { container } = renderWithLocale(
          locale,
          React.createElement(MobileV2PodHandoverCard, {
            theme,
            strings,
            modes,
            selected,
            loading: false,
            offline: false,
            onOpen: jest.fn(),
          }),
        );
        const row = screen.getByTestId("mobile-v2-pod-handover");
        const expectedAction = selected === null ? strings.pod.handoverChoose : strings.pod.handoverChange;
        expect(row.getAttribute("aria-label")).toBeNull();
        expect(screen.getByRole("button", { name: new RegExp(expectedAction) })).toBe(row);
        assertLabelInNameOnLabeledControls(container);
      }
    },
  );

  test.each(["en-SA", "ar-SA"] as const)(
    "MobileV2PodHandoverSheet radios emit aria-checked without aria-selected and satisfy Label in Name (%s)",
    (locale) => {
      const strings = locale === "ar-SA" ? AR_STRINGS : EN_STRINGS;
      const { container } = renderWithLocale(
        locale,
        React.createElement(MobileV2PodHandoverSheet, {
          theme,
          strings,
          visible: true,
          modes,
          selected: "recipient",
          stepsFor: () => ["photo", "otp"],
          methodName: (m) => m,
          onSelect: jest.fn(),
          onClose: jest.fn(),
        }),
      );
      const radios = screen.getAllByRole("radio");
      expect(radios).toHaveLength(2);
      expect(radios[0]?.getAttribute("aria-checked")).toBe("true");
      expect(radios[1]?.getAttribute("aria-checked")).toBe("false");
      expect(container.querySelectorAll("[aria-selected]")).toHaveLength(0);
      assertLabelInNameOnLabeledControls(container);
    },
  );
});
