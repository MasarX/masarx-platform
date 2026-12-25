/** @jest-environment jsdom */
// #1964: FieldOps shell titles, end-of-route reconciliation checklist rows
// (parcels, cash, devices, final sync), and reconciliation / COD-handoff
// submission toasts render localized English and Arabic copy with display-locale
// digits and zero English fallbacks in Arabic.

import { dirname } from "node:path";
import * as React from "react";
import { act, render } from "@testing-library/react";

import { AR_STRINGS, EN_STRINGS } from "../../../apps/fieldops/src/i18n";
import { MOBILE_V2_PREVIEW_EOR } from "../../../apps/fieldops/src/fixtures/mobile-v2-eor-fixtures";
import type { MobileV2CodLedgerScreenProps } from "../../../apps/fieldops/src/mobile-v2-cod-ledger-screen";
import type {
  MobileV2EorChecklistItem,
  MobileV2EorScreenProps,
} from "../../../apps/fieldops/src/mobile-v2-eor-screen";
import type {
  MobileV2NavigationItem,
  MobileV2NavigationSection,
} from "../../../apps/fieldops/src/mobile-v2-navigation";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const shellModule = "../../../apps/fieldops/src/mobile-v2-shell";
const navigationFixtureModule = "../../../apps/fieldops/src/fixtures/mobile-v2-nav-fixtures";
const rpcHooksModule = "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
const themeContextModule = "../../../apps/fieldops/src/mobile-v2-theme-context";
const eorScreenModule = "../../../apps/fieldops/src/mobile-v2-eor-screen";
const codLedgerScreenModule = "../../../apps/fieldops/src/mobile-v2-cod-ledger-screen";

type NavItem = { readonly id: string; readonly label: string };
type ShellToast = {
  readonly id: string;
  readonly message: string;
  readonly kind: string;
};
type ShellProps = {
  readonly children?: React.ReactNode;
  readonly title?: string;
  readonly sub?: string;
  readonly toast?: ShellToast | null;
  readonly tabs: {
    readonly activeItemId: string;
    readonly visibleSections: ReadonlyArray<MobileV2NavigationSection>;
    readonly onPressTab: (item: NavItem) => void;
  };
};
type AnyElement = React.ReactElement<Record<string, unknown>>;

const mockTrees: AnyElement[] = [];
let mockLocale = "en";
let mockEorSubmitError: Error | null = null;
let mockCashDropSubmitError: Error | null = null;

const mockNative = () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
  Platform: { OS: "android", Version: 35 },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  Text: "Text",
  View: "View",
});

beforeAll(() => {
  jest.doMock(
    require.resolve("react", { paths: [dirname(require.resolve(previewModule))] }),
    () => jest.requireActual("react"),
  );
  jest.doMock("react-native", mockNative);
  try {
    jest.doMock(require.resolve("../../../apps/fieldops/node_modules/react-native"), mockNative);
  } catch {
    // With hoisted dependencies, the module-name mock covers the screen.
  }
  jest.doMock("../../../apps/fieldops/src/mobile-v2-icon", () => ({ FxIcon: () => null }));
  const paths = [dirname(require.resolve(previewModule))];
  for (const name of ["expo-camera", "expo-device", "expo-location", "expo-status-bar", "react-native-svg"]) {
    jest.doMock(require.resolve(name, { paths }), () => ({}));
  }
  jest.doMock("expo-constants", () => ({ __esModule: true, default: {} }));
  jest.doMock("expo-crypto", () => ({
    CryptoDigestAlgorithm: { SHA256: "SHA-256" },
    digestStringAsync: jest.fn().mockResolvedValue("a".repeat(64)),
  }));
  jest.doMock("expo-network", () => ({
    getNetworkStateAsync: async () => ({ isConnected: true, isInternetReachable: true }),
    addNetworkStateListener: () => ({ remove: jest.fn() }),
  }));
  jest.doMock("react-native-safe-area-context", () => ({
    SafeAreaProvider: ({ children }: React.PropsWithChildren) => children,
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-background-location", () => ({
    stopBackgroundLocationTracking: jest.fn(),
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-crash-reporting", () => ({
    setMobileCrashReportingUser: jest.fn(),
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-storage", () => ({
    createFieldOpsStorage: () => ({ getItem: async () => null, setItem: async () => undefined }),
  }));
  jest.doMock(navigationFixtureModule, () => {
    const actual = jest.requireActual(navigationFixtureModule) as typeof import("../../../apps/fieldops/src/fixtures/mobile-v2-nav-fixtures");
    const extraNavItem = (id: string, label: string, href: string): MobileV2NavigationItem => ({
      id,
      label,
      href,
      capability: "tasks.read",
      icon: "list",
      roles: null,
      defaultHome: false,
      disabledReason: null,
    });
    return {
      ...actual,
      MOBILE_V2_PREVIEW_NAV: actual.MOBILE_V2_PREVIEW_NAV.map((section) => {
        const items = section.items.map((item) => ({ ...item, roles: null }));
        if (section.id === "v2-network-ops") {
          return {
            ...section,
            items: [
              ...items,
              extraNavItem("mobile-settlements", "Settlements", "/mobile/settlements"),
              extraNavItem("mobile-outbox", "Outbox", "/mobile/outbox"),
            ],
          };
        }
        return { ...section, items };
      }),
    };
  });
  jest.doMock(rpcHooksModule, () => {
    const actual = jest.requireActual(rpcHooksModule) as typeof import("../../../apps/fieldops/src/mobile-v2-rpc-hooks");
    return {
      ...actual,
      useFieldopsSubmitEodReconMutation: () => ({
        isPending: false,
        mutate: (
          _input: unknown,
          callbacks?: {
            readonly onSuccess?: (data: unknown) => void;
            readonly onError?: (err: Error) => void;
          },
        ) => {
          if (mockEorSubmitError !== null) {
            callbacks?.onError?.(mockEorSubmitError);
          } else {
            callbacks?.onSuccess?.({
              decisionLogId: "00000000-0000-4000-8000-000000001964",
              state: "clean",
            });
          }
        },
      }),
      useFieldopsSignCashDropMutation: () => ({
        isPending: false,
        mutate: (
          _input: unknown,
          callbacks?: {
            readonly onSuccess?: (data: unknown) => Promise<void> | void;
            readonly onError?: (err: Error) => void;
          },
        ) => {
          if (mockCashDropSubmitError !== null) {
            callbacks?.onError?.(mockCashDropSubmitError);
          } else {
            void callbacks?.onSuccess?.({
              decisionLogId: "00000000-0000-4000-8000-000000001965",
              state: "balanced",
            });
          }
        },
      }),
    };
  });
  jest.doMock(themeContextModule, () => {
    const actual = jest.requireActual(themeContextModule) as typeof import("../../../apps/fieldops/src/mobile-v2-theme-context");
    const { MOBILE_V2_THEMES: themes } = jest.requireActual(
      "../../../apps/fieldops/src/mobile-v2-themes",
    ) as typeof import("../../../apps/fieldops/src/mobile-v2-themes");
    const { MOBILE_V2_DEFAULT_DISPLAY_PREFS: prefs } = jest.requireActual(
      "../../../apps/fieldops/src/mobile-v2-display-prefs",
    ) as typeof import("../../../apps/fieldops/src/mobile-v2-display-prefs");
    const value = {
      isHydrated: true,
      themeKey: "hivis" as const,
      theme: themes.hivis,
      get prefs() {
        return { ...prefs, locale: mockLocale };
      },
      get locale() {
        return mockLocale;
      },
      direction: prefs.direction,
      density: prefs.density,
      setTheme: () => undefined,
      setLocale: () => undefined,
      setDensity: () => undefined,
      reload: async () => undefined,
    };
    function CapturePreviewBody({ children }: React.PropsWithChildren): null {
      const body = React.Children.toArray(children).at(-1);
      if (!React.isValidElement(body) || typeof body.type !== "function") {
        throw new Error("Expected the preview body");
      }
      const renderBody = body.type as (props: unknown) => AnyElement;
      mockTrees.push(renderBody(body.props));
      return null;
    }
    return {
      ...actual,
      MobileV2ThemeProvider: ({ children }: React.PropsWithChildren) =>
        React.createElement(
          actual.__INTERNAL_MOBILE_V2_THEME.Context.Provider,
          { value },
          React.createElement(CapturePreviewBody, null, children),
        ),
    };
  });
});

function latestShell(): ShellProps {
  const { ScreenShell } = require(shellModule) as typeof import("../../../apps/fieldops/src/mobile-v2-shell");
  const tree = mockTrees.at(-1);
  if (tree === undefined) throw new Error("Expected a rendered preview body");
  const shell = React.Children.toArray(tree.props.children as React.ReactNode).find(
    (child): child is AnyElement => React.isValidElement(child) && child.type === ScreenShell,
  );
  if (shell === undefined) throw new Error("Expected the screen shell");
  return shell.props as unknown as ShellProps;
}

function findElement<P>(
  children: React.ReactNode,
  component: React.ComponentType<P>,
): React.ReactElement<P> | undefined {
  for (const child of React.Children.toArray(children)) {
    if (!React.isValidElement<P & { readonly children?: React.ReactNode }>(child)) continue;
    if (child.type === component) return child;
    const nested = findElement(child.props.children, component);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function collectText(node: React.ReactNode): string[] {
  if (typeof node === "string") return [node];
  if (typeof node === "number") return [String(node)];
  if (Array.isArray(node)) return node.flatMap(collectText);
  if (!React.isValidElement<{ readonly children?: React.ReactNode }>(node)) return [];
  // The account kit's rows are read as drawn.
  if (typeof node.type === "function" && /^Ak[A-Z]/.test(node.type.name)) {
    return collectText((node.type as (props: unknown) => React.ReactNode)(node.props));
  }
  return collectText(node.props.children);
}

function collectCheckboxRows(
  node: React.ReactNode,
): Array<{ readonly label: string; readonly texts: ReadonlyArray<string> }> {
  if (Array.isArray(node)) return node.flatMap(collectCheckboxRows);
  if (!React.isValidElement<{ readonly accessibilityRole?: string; readonly accessibilityLabel?: string; readonly children?: React.ReactNode }>(node)) {
    return [];
  }
  if (typeof node.type === "function" && /^Ak[A-Z]/.test(node.type.name)) {
    return collectCheckboxRows((node.type as (props: unknown) => React.ReactNode)(node.props));
  }
  const own =
    node.props.accessibilityRole === "checkbox"
      ? [{ label: node.props.accessibilityLabel ?? "", texts: collectText(node.props.children) }]
      : [];
  return [...own, ...collectCheckboxRows(node.props.children)];
}

describe("FieldOps shell titles in English and Arabic (#1964)", () => {
  const SHELL_TITLE_CASES: ReadonlyArray<readonly [string, string, string, string]> = [
    ["mobile-tasks", "Smart inbox", "الوارد الذكي", "الوارد الذكي"],
    ["mobile-route", "My route", "مساري", "مساري"],
    ["mobile-map", "Live route", "المسار المباشر", "المسار المباشر"],
    ["mobile-stop", "Stop 3 of 12", "المحطة ٣ من ١٢", "المحطة 3 من 12"],
    ["mobile-pod", "POD · STP-003", "إثبات التسليم · STP-003", "إثبات التسليم · STP-003"],
    ["mobile-scan", "Scan parcels", "مسح الطرود", "مسح الطرود"],
    ["mobile-loader-scan", "Scan parcels", "مسح الطرود", "مسح الطرود"],
    ["mobile-pickups", "Pickups", "الاستلامات", "الاستلامات"],
    ["mobile-pickup-detail", "Pickup", "الاستلام", "الاستلام"],
    ["mobile-trips", "Trips", "الرحلات", "الرحلات"],
    ["mobile-trip-detail", "Riyadh North to Dammam East", "\u200F\u2068Riyadh North\u2069 إلى \u2068Dammam East\u2069", "\u200F\u2068Riyadh North\u2069 إلى \u2068Dammam East\u2069"],
    ["mobile-trip-nav", "To Dammam East", "إلى \u2068Dammam East\u2069", "إلى \u2068Dammam East\u2069"],
    ["mobile-sortation", "Sorting", "الفرز", "الفرز"],
    ["mobile-lookup", "Find a shipment", "البحث عن شحنة", "البحث عن شحنة"],
    ["mobile-today", "Hello, Khalid", "مرحبًا، Khalid", "مرحبًا، Khalid"],
    ["mobile-pre-shift", "Before you start", "قبل أن تبدأ", "قبل أن تبدأ"],
    ["mobile-cleaning", "Vehicle cleaning", "نظافة المركبة", "نظافة المركبة"],
    ["mobile-kyc-id", "Identity and documents", "الهوية والوثائق", "الهوية والوثائق"],
    ["mobile-kyc-vehicle", "Vehicle registration", "تسجيل المركبة", "تسجيل المركبة"],
    ["mobile-kyc-vehicle-photos", "Vehicle photos", "صور المركبة", "صور المركبة"],
    ["mobile-wallet", "Wallet", "المحفظة", "المحفظة"],
    ["mobile-returns", "Returns to hub", "مرتجعات المركز", "مرتجعات المركز"],
    ["mobile-hub-pickup", "Hub pickup", "الاستلام من المركز", "الاستلام من المركز"],
    ["mobile-hold", "On hold", "المعلّقة", "المعلّقة"],
    ["mobile-cash-drop", "Cash drop", "تسليم النقد", "تسليم النقد"],
    ["mobile-cod-ledger", "Cash ledger", "سجل النقد", "سجل النقد"],
    ["mobile-settlements", "Settlements", "التسويات", "التسويات"],
    ["mobile-eor", "End of route", "نهاية المسار", "نهاية المسار"],
    ["mobile-outbox", "Waiting to send", "بانتظار الإرسال", "بانتظار الإرسال"],
    ["mobile-more", "More", "المزيد", "المزيد"],
    ["mobile-loader-today", "Hello, Omar", "مرحبًا، Omar", "مرحبًا، Omar"],
    ["mobile-rider-today", "Hello, Omar", "مرحبًا، Omar", "مرحبًا، Omar"],
    ["mobile-supervisor-today", "Approvals", "الموافقات", "الموافقات"],
  ];

  test.each([
    ["en", 1],
    ["ar-SA", 2],
    ["ar-AE", 3],
  ] as const)("renders every shell tab title in %s with zero English fallbacks in Arabic", (locale, col) => {
    mockLocale = locale;
    mockTrees.length = 0;
    const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
    const view = render(React.createElement(MobileV2PreviewScreen));

    for (const row of SHELL_TITLE_CASES) {
      const tabId = row[0];
      const englishTitle = row[1];
      const expectedTitle = row[col];
      act(() => latestShell().tabs.onPressTab({ id: tabId, label: tabId }));
      const actualTitle = latestShell().title;
      expect({ tabId, title: actualTitle }).toEqual({ tabId, title: expectedTitle });
      if (locale.startsWith("ar")) {
        expect(actualTitle).toMatch(/[\u0600-\u06ff]/);
        expect(actualTitle).not.toBe(englishTitle);
      }
    }

    view.unmount();
  });
});

describe("FieldOps EOR checklist row localization (#1964)", () => {
  const rpcChecklist: ReadonlyArray<MobileV2EorChecklistItem> = [
    { id: "parcels", icon: "package", label: "Returned undelivered parcels", sub: "5 parcels in vehicle" },
    { id: "cash", icon: "cash", label: "Hand over COD cash", sub: "No COD collected" },
    { id: "devices", icon: "shield", label: "Plug in handheld + scanner", sub: "Battery report uploaded" },
    { id: "sync", icon: "cloud-up", label: "Final sync", sub: "Outbox check" },
  ];

  test.each([
    [
      "en",
      [
        ["Return parcels", "5 parcels in vehicle"],
        ["Hand over cash", "No cash collected"],
        ["Return phone and scanner", "Plug both in to charge"],
        ["Send saved changes", "Check nothing is waiting"],
      ],
    ],
    [
      "ar-SA",
      [
        ["إرجاع الطرود", "الطرود في المركبة: ٥"],
        ["تسليم النقد", "لم يُحصّل نقد"],
        ["إعادة الهاتف والماسح", "وصّلهما بالشاحن"],
        ["إرسال التغييرات", "تأكد أن لا شيء بانتظار الإرسال"],
      ],
    ],
    [
      "ar-AE",
      [
        ["إرجاع الطرود", "الطرود في المركبة: 5"],
        ["تسليم النقد", "لم يُحصّل نقد"],
        ["إعادة الهاتف والماسح", "وصّلهما بالشاحن"],
        ["إرسال التغييرات", "تأكد أن لا شيء بانتظار الإرسال"],
      ],
    ],
  ] as const)("localizes every RPC checklist row in %s with display-locale digits", (locale, expectedRows) => {
    const { MobileV2EorScreen } = require(eorScreenModule) as typeof import("../../../apps/fieldops/src/mobile-v2-eor-screen");
    const tree = MobileV2EorScreen({
      theme: MOBILE_V2_THEMES.light,
      locale,
      timeZone: null,
      summary: { delivered: 19, total: 24, failed: 2 },
      checklist: rpcChecklist,
      checked: new Set<string>(),
      onToggle: () => undefined,
    });

    const rows = collectCheckboxRows(tree);
    expect(rows).toHaveLength(4);
    expectedRows.forEach(([expectedLabel, expectedSub], index) => {
      expect(rows[index]?.label).toBe(expectedLabel);
      expect(rows[index]?.texts).toEqual([expectedLabel, expectedSub]);
    });

    if (locale.startsWith("ar")) {
      const rendered = rows.flatMap((row) => row.texts).join(" | ");
      for (const englishLeak of [
        "Returned undelivered parcels",
        "parcels in vehicle",
        "Hand over COD cash",
        "No COD collected",
        "Plug in handheld",
        "Battery report uploaded",
        "Final sync",
        "Outbox check",
      ]) {
        expect(rendered).not.toContain(englishLeak);
      }
      if (locale === "ar-AE") expect(rendered).not.toMatch(/[٠-٩]/);
    }
  });

  test.each([
    [
      "en",
      [
        ["Return parcels", "14 parcels in vehicle"],
        ["Hand over cash", "\u2068SAR\u00a01,240.00\u2069 collected"],
        ["Return phone and scanner", "Plug both in to charge"],
        ["Send saved changes", "3 waiting to send"],
      ],
    ],
    [
      "ar-SA",
      [
        ["إرجاع الطرود", "الطرود في المركبة: ١٤"],
        ["تسليم النقد", "تم تحصيل \u2068\u200f١٬٢٤٠٫٠٠\u00a0SAR\u2069"],
        ["إعادة الهاتف والماسح", "وصّلهما بالشاحن"],
        ["إرسال التغييرات", "٣ تغييرات بانتظار الإرسال"],
      ],
    ],
    [
      "ar-AE",
      [
        ["إرجاع الطرود", "الطرود في المركبة: 14"],
        ["تسليم النقد", "تم تحصيل \u2068\u200f1,240.00\u00a0SAR\u2069"],
        ["إعادة الهاتف والماسح", "وصّلهما بالشاحن"],
        ["إرسال التغييرات", "3 تغييرات بانتظار الإرسال"],
      ],
    ],
  ] as const)("localizes preview fixture checklist counts and amounts in %s", (locale, expectedRows) => {
    const { MobileV2EorScreen } = require(eorScreenModule) as typeof import("../../../apps/fieldops/src/mobile-v2-eor-screen");
    const tree = MobileV2EorScreen({
      theme: MOBILE_V2_THEMES.light,
      locale,
      timeZone: null,
      currency: "SAR",
      summary: MOBILE_V2_PREVIEW_EOR.summary,
      checklist: MOBILE_V2_PREVIEW_EOR.checklist,
      checked: new Set<string>(),
      onToggle: () => undefined,
    });

    const rows = collectCheckboxRows(tree);
    expect(rows).toHaveLength(4);
    expectedRows.forEach(([expectedLabel, expectedSub], index) => {
      expect(rows[index]?.label).toBe(expectedLabel);
      expect(rows[index]?.texts).toEqual([expectedLabel, expectedSub]);
    });
  });

  test("localizes singular parcel/write counts, See cash drop, and final_sync alias in Arabic", () => {
    const { MobileV2EorScreen } = require(eorScreenModule) as typeof import("../../../apps/fieldops/src/mobile-v2-eor-screen");
    const tree = MobileV2EorScreen({
      theme: MOBILE_V2_THEMES.light,
      locale: "ar-SA",
      timeZone: null,
      summary: { delivered: 9, total: 10, failed: 1 },
      checklist: [
        { id: "parcels", icon: "package", label: "Returned undelivered parcels", sub: "1 parcels in vehicle" },
        { id: "cash", icon: "cash", label: "Hand over COD cash", sub: "See cash drop" },
        { id: "final_sync", icon: "cloud-up", label: "Final sync", sub: "1 write pending" },
      ],
      checked: new Set<string>(),
      onToggle: () => undefined,
    });

    const rows = collectCheckboxRows(tree);
    expect(rows.map((r) => r.texts)).toEqual([
      ["إرجاع الطرود", "طرد واحد في المركبة"],
      ["تسليم النقد", "راجع تسليم النقد"],
      ["إرسال التغييرات", "تغيير واحد بانتظار الإرسال"],
    ]);
  });
});

describe("FieldOps EOR and COD handoff submission toasts (#1964)", () => {
  beforeEach(() => {
    mockEorSubmitError = null;
    mockCashDropSubmitError = null;
  });

  test.each([
    ["en", EN_STRINGS],
    ["ar-SA", AR_STRINGS],
  ] as const)("localizes EOR incomplete, success, and error toasts in %s", (locale, strings) => {
    mockLocale = locale;
    mockTrees.length = 0;
    const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
    const { MobileV2EorScreen } = require(eorScreenModule) as typeof import("../../../apps/fieldops/src/mobile-v2-eor-screen");
    const view = render(React.createElement(MobileV2PreviewScreen));

    act(() => latestShell().tabs.onPressTab({ id: "mobile-eor", label: "EOR" }));
    const initialEor = findElement<MobileV2EorScreenProps>(latestShell().children, MobileV2EorScreen);
    if (initialEor === undefined) throw new Error("Expected MobileV2EorScreen");

    // 1) Incomplete checklist warning toast
    act(() => initialEor.props.onComplete?.());
    expect(latestShell().toast?.message).toBe(strings.eor.completeAllFirst);
    expect(latestShell().toast?.kind).toBe("warning");

    // Toggle all checklist items on
    for (const item of initialEor.props.checklist) {
      act(() => {
        const current = findElement<MobileV2EorScreenProps>(latestShell().children, MobileV2EorScreen);
        current?.props.onToggle(item.id);
      });
    }

    // 2) Submit success toast
    mockEorSubmitError = null;
    act(() => {
      const ready = findElement<MobileV2EorScreenProps>(latestShell().children, MobileV2EorScreen);
      ready?.props.onComplete?.();
    });
    expect(latestShell().toast?.message).toBe(strings.eor.submitSuccess);
    expect(latestShell().toast?.kind).toBe("success");

    // 3) Submit error toast — never leaks raw English Error.message in Arabic
    mockEorSubmitError = new Error("Synthetic raw server rejection");
    act(() => {
      const ready = findElement<MobileV2EorScreenProps>(latestShell().children, MobileV2EorScreen);
      ready?.props.onComplete?.();
    });
    expect(latestShell().toast?.message).toBe(strings.eor.submitFailed);
    expect(latestShell().toast?.kind).toBe("danger");
    expect(latestShell().toast?.message).not.toContain("Synthetic raw server rejection");

    if (locale.startsWith("ar")) {
      expect(strings.eor.completeAllFirst).toMatch(/[\u0600-\u06ff]/);
      expect(strings.eor.submitSuccess).toMatch(/[\u0600-\u06ff]/);
      expect(strings.eor.submitFailed).toMatch(/[\u0600-\u06ff]/);
    }

    view.unmount();
  });

  test.each([
    ["en", EN_STRINGS],
    ["ar-SA", AR_STRINGS],
  ] as const)("localizes COD ledger handoff error toast in %s without leaking raw English error text", (locale, strings) => {
    mockLocale = locale;
    mockTrees.length = 0;
    const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
    const { MobileV2CodLedgerScreen } = require(codLedgerScreenModule) as typeof import("../../../apps/fieldops/src/mobile-v2-cod-ledger-screen");
    const view = render(React.createElement(MobileV2PreviewScreen));

    act(() => latestShell().tabs.onPressTab({ id: "mobile-cod-ledger", label: "COD" }));
    const ledger = findElement<MobileV2CodLedgerScreenProps>(latestShell().children, MobileV2CodLedgerScreen);
    if (ledger === undefined) throw new Error("Expected MobileV2CodLedgerScreen");

    mockCashDropSubmitError = new Error("Synthetic raw handover rejection");
    act(() => ledger.props.onHandOver?.());
    expect(latestShell().toast?.message).toBe(strings.cashDrop.handoffFailed);
    expect(latestShell().toast?.kind).toBe("danger");
    expect(latestShell().toast?.message).not.toContain("Synthetic raw handover rejection");

    view.unmount();
  });
});
