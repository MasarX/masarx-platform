/** @jest-environment jsdom */
// #1963: reopening the FieldOps incident sheet in signed-in live mode (including
// after a full reload) requests `resolve_fieldops_latest_incident_v1` and renders
// the persisted incident receipt; preview/showcase mode never calls the RPC; and
// the incident receipt and sheet copy localize cleanly in English and Arabic with
// policy digits and bidi isolation. Synthetic ids only.

import { dirname } from "node:path";
import * as React from "react";
import { QueryClient } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";

import { MOBILE_V2_PREVIEW_INCIDENT_TYPES } from "../../../apps/fieldops/src/fixtures/mobile-v2-incident-fixtures";
import { parseMobileV2IncidentTypeList } from "../../../apps/fieldops/src/mobile-v2-incident-types";
import { MOBILE_V2_DEVICE_ID_STORAGE_KEY } from "../../../apps/fieldops/src/mobile-v2-driver-shift";
import type { MobileV2IncidentReadback } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import type { MobileV2IncidentSheetProps } from "../../../apps/fieldops/src/mobile-v2-sheet-incident";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const moreModule = "../../../apps/fieldops/src/mobile-v2-more-screen";
const sheetModule = "../../../apps/fieldops/src/mobile-v2-sheet-incident";
const shellModule = "../../../apps/fieldops/src/mobile-v2-shell";
const supervisorModule = "../../../apps/fieldops/src/mobile-v2-supervisor-screen";
const themeContextModule = "../../../apps/fieldops/src/mobile-v2-theme-context";

const DEVICE = "00000000-0000-4000-8000-000000001963";
const INCIDENT_ID = "11111111-2222-4333-8444-555555555555";
const DECISION_LOG_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const SECOND_INCIDENT_ID = "22222222-3333-4444-8555-666666666666";
const SECOND_DECISION_LOG_ID = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
const SUBMITTED_AT = "2026-05-27T13:20:00Z";

type AnyElement = React.ReactElement<Record<string, unknown>>;
type Render = (props: unknown) => AnyElement;
type ShellProps = {
  readonly tabs: { readonly onPressTab: (item: { readonly id: string; readonly label: string }) => void };
  readonly children?: React.ReactNode;
};

const mockTrees: AnyElement[] = [];
let mockLocale: "en-SA" | "ar-SA" | "ar-AE" = "en-SA";
const mockStorage = {
  getItem: async (key: string) => (key === MOBILE_V2_DEVICE_ID_STORAGE_KEY ? DEVICE : null),
  setItem: jest.fn().mockResolvedValue(undefined),
  removeItem: jest.fn().mockResolvedValue(undefined),
};

const mockNative = () => ({
  ActivityIndicator: "ActivityIndicator",
  Animated: { View: "AnimatedView", Value: class {}, timing: () => ({ start: () => undefined }) },
  AppState: { addEventListener: () => ({ remove: () => undefined }) },
  BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
  Easing: { out: () => 0, cubic: 0 },
  Platform: { OS: "android", Version: 35, select: (options: { readonly default?: unknown }) => options.default },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  Text: "Text",
  TextInput: "TextInput",
  View: "View",
});

beforeAll(() => {
  // The screen must share the renderer's React instance.
  jest.doMock(require.resolve("react", { paths: [dirname(require.resolve(previewModule))] }), () => jest.requireActual("react"));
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
    createFieldOpsStorage: () => mockStorage,
  }));
  jest.doMock(themeContextModule, () => {
    const actual = jest.requireActual(themeContextModule) as typeof import("../../../apps/fieldops/src/mobile-v2-theme-context");
    const { MOBILE_V2_THEMES: themes } = jest.requireActual("../../../apps/fieldops/src/mobile-v2-themes") as typeof import("../../../apps/fieldops/src/mobile-v2-themes");
    const { MOBILE_V2_DEFAULT_DISPLAY_PREFS: prefs } = jest.requireActual("../../../apps/fieldops/src/mobile-v2-display-prefs") as typeof import("../../../apps/fieldops/src/mobile-v2-display-prefs");
    function CaptureScreen({ children }: React.PropsWithChildren): null {
      const body = React.Children.toArray(children).at(-1);
      if (!React.isValidElement(body) || typeof body.type !== "function") {
        throw new Error("Expected a body component inside MobileV2ThemeProvider");
      }
      let rendered = (body.type as Render)(body.props);
      if (React.isValidElement(rendered) && typeof rendered.type === "function") {
        rendered = (rendered.type as Render)(rendered.props);
      }
      mockTrees.push(rendered);
      return null;
    }
    return {
      ...actual,
      MobileV2ThemeProvider: ({ children }: React.PropsWithChildren) => {
        const direction = mockLocale.startsWith("ar") ? "rtl" : "ltr";
        const value = {
          isHydrated: true,
          themeKey: "hivis" as const,
          theme: themes.hivis,
          prefs: { ...prefs, locale: mockLocale, direction },
          locale: mockLocale,
          direction,
          density: prefs.density,
          setTheme: () => undefined,
          setLocale: () => undefined,
          setDensity: () => undefined,
          reload: async () => undefined,
        };
        return React.createElement(
          actual.__INTERNAL_MOBILE_V2_THEME.Context.Provider,
          { value },
          React.createElement(CaptureScreen, null, children),
        );
      },
    };
  });
});

function latestTree(): AnyElement {
  const tree = mockTrees.at(-1);
  if (tree === undefined) throw new Error("Expected a rendered preview body");
  return tree;
}

function latestShell(): ShellProps {
  const { ScreenShell } = require(shellModule) as typeof import("../../../apps/fieldops/src/mobile-v2-shell");
  const shell = React.Children.toArray(latestTree().props.children as React.ReactNode)
    .find((child): child is AnyElement => React.isValidElement(child) && child.type === ScreenShell);
  if (shell === undefined) throw new Error("Expected the screen shell");
  return shell.props as unknown as ShellProps;
}

function latestMore(): AnyElement {
  const { MobileV2MoreScreen } = require(moreModule) as typeof import("../../../apps/fieldops/src/mobile-v2-more-screen");
  const more = React.Children.toArray(latestShell().children)
    .find((child): child is AnyElement => React.isValidElement(child) && child.type === MobileV2MoreScreen);
  if (more === undefined) throw new Error("Expected the More screen");
  return more;
}

function latestIncidentSheet(): MobileV2IncidentSheetProps {
  const { MobileV2IncidentSheet } = require(sheetModule) as typeof import("../../../apps/fieldops/src/mobile-v2-sheet-incident");
  const sheet = React.Children.toArray(latestTree().props.children as React.ReactNode)
    .find((child): child is AnyElement => React.isValidElement(child) && child.type === MobileV2IncidentSheet);
  if (sheet === undefined) throw new Error("Expected the incident sheet");
  return sheet.props as unknown as MobileV2IncidentSheetProps;
}

function findElementOfType(node: React.ReactNode, targetType: unknown): AnyElement | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElementOfType(child, targetType);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (!React.isValidElement<Record<string, unknown>>(node)) return undefined;
  if (node.type === targetType) return node;
  return findElementOfType(node.props.children as React.ReactNode, targetType);
}

function latestSupervisorScreen() {
  const { MobileV2SupervisorScreen } = require(supervisorModule) as typeof import("../../../apps/fieldops/src/mobile-v2-supervisor-screen");
  const screenEl = findElementOfType(latestShell().children, MobileV2SupervisorScreen);
  if (screenEl === undefined) throw new Error("Expected the supervisor Approvals screen");
  return screenEl.props as unknown as import("../../../apps/fieldops/src/mobile-v2-supervisor-screen").MobileV2SupervisorScreenProps;
}

function collectNodeText(node: React.ReactNode): string[] {
  if (node === null || node === undefined || typeof node === "boolean") return [];
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (Array.isArray(node)) return node.flatMap(collectNodeText);
  if (!React.isValidElement<Record<string, unknown>>(node)) return [];
  const p = node.props;
  const out: string[] = [];
  for (const key of ["title", "subtitle", "accessibilityLabel", "placeholder"] as const) {
    if (typeof p[key] === "string") out.push(p[key] as string);
  }
  if (p.primary !== undefined) out.push(...collectNodeText(p.primary as React.ReactNode));
  if (p.children !== undefined) out.push(...collectNodeText(p.children as React.ReactNode));
  return out;
}

function renderIncidentSheetTexts(props: MobileV2IncidentSheetProps): string[] {
  const { MobileV2IncidentSheet } = require(sheetModule) as typeof import("../../../apps/fieldops/src/mobile-v2-sheet-incident");
  return collectNodeText(MobileV2IncidentSheet(props));
}

function makePersistedIncidentRow(overrides: Record<string, unknown> = {}) {
  return {
    incident_id: INCIDENT_ID,
    decision_log_id: DECISION_LOG_ID,
    type_id: "collision",
    severity: "high",
    statement: "Side impact at gate 4",
    stop_id: null,
    photo_storage_path: null,
    submitted_at: SUBMITTED_AT,
    ...overrides,
  };
}

function mountLiveShell(
  locale: "en-SA" | "ar-SA" | "ar-AE",
  apiRpc: jest.Mock,
  timeZone = "UTC",
  queryClient?: QueryClient,
  activeRole: "driver" | "supervisor" = "driver",
  publicRpc?: jest.Mock,
): ReturnType<typeof render> {
  mockLocale = locale;
  mockTrees.length = 0;
  const { MobileV2NativeShell } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
  const rpc = publicRpc ?? jest.fn(async (name: string) =>
    name === "resolve_mobile_attestation_policy" ? { data: [], error: null } : { data: null, error: null });
  return render(React.createElement(MobileV2NativeShell, {
    supabase: { rpc, schema: () => ({ rpc: apiRpc }) } as unknown as React.ComponentProps<typeof MobileV2NativeShell>["supabase"],
    activeRole,
    deviceId: DEVICE,
    timeZone,
    queryClient,
    localStores: {
      outboxStore: { clear: jest.fn() },
      cacheStore: { clear: jest.fn() },
      appQueryClient: { clear: jest.fn() },
    },
  }));
}

function createLiveApiRpc(
  resolveLatest: () => Promise<{ readonly data: unknown; readonly error: unknown }>,
): jest.Mock {
  return jest.fn(async (name: string) => {
    if (name === "resolve_mobile_incident_policy_v1") {
      return { data: [{ value: { version: 1, types: MOBILE_V2_PREVIEW_INCIDENT_TYPES } }], error: null };
    }
    if (name === "resolve_fieldops_latest_incident_v1") {
      return resolveLatest();
    }
    return { data: null, error: null };
  });
}

describe("FieldOps incident sheet reopen readback (#1963)", () => {
  test("requests resolve_fieldops_latest_incident_v1 on open after reload and renders persisted receipt", async () => {
    let row = makePersistedIncidentRow();
    const apiRpc = createLiveApiRpc(async () => ({
      data: { active_role: "driver", latest_incident: row },
      error: null,
    }));

    const view = mountLiveShell("en-SA", apiRpc);
    expect(apiRpc.mock.calls.filter(([name]) => name === "resolve_fieldops_latest_incident_v1")).toHaveLength(0);

    act(() => latestShell().tabs.onPressTab({ id: "mobile-more", label: "More" }));
    act(() => {
      (latestMore().props.onOpenIncident as () => void)();
    });

    await waitFor(() => {
      const sheet = latestIncidentSheet();
      if (!sheet.visible || sheet.latestIncident?.incidentId !== INCIDENT_ID) {
        throw new Error("Expected latest persisted incident readback on open");
      }
    });

    const firstCalls = apiRpc.mock.calls.filter(([name]) => name === "resolve_fieldops_latest_incident_v1");
    expect(firstCalls).toHaveLength(1);
    expect(firstCalls[0]?.[1]).toEqual({ p_active_role: "driver", p_context: {} });
    expect(latestIncidentSheet().latestIncident).toEqual({
      incidentId: INCIDENT_ID,
      decisionLogId: DECISION_LOG_ID,
      typeId: "collision",
      severity: "high",
      statement: "Side impact at gate 4",
      stopId: null,
      photoPath: null,
      submittedAt: SUBMITTED_AT,
    });

    const renderedEn = renderIncidentSheetTexts(latestIncidentSheet()).join("\n");
    expect(renderedEn).toContain("Latest incident saved");
    expect(renderedEn).toContain("Accident - Severity: High");
    expect(renderedEn).toContain("Side impact at gate 4");

    // Closing and reopening refetches fresh state (staleTime: 0).
    row = makePersistedIncidentRow({
      incident_id: SECOND_INCIDENT_ID,
      decision_log_id: SECOND_DECISION_LOG_ID,
      type_id: "breakdown",
      severity: "med",
      statement: "Flat rear tire",
    });
    act(() => latestIncidentSheet().onClose());
    act(() => {
      (latestMore().props.onOpenIncident as () => void)();
    });

    await waitFor(() => {
      if (latestIncidentSheet().latestIncident?.incidentId !== SECOND_INCIDENT_ID) {
        throw new Error("Expected fresh readback on reopen");
      }
    });
    expect(apiRpc.mock.calls.filter(([name]) => name === "resolve_fieldops_latest_incident_v1")).toHaveLength(2);
    view.unmount();

    // Simulate a full browser reload with a fresh shell and QueryClient.
    const reloaded = mountLiveShell("ar-SA", apiRpc);
    act(() => latestShell().tabs.onPressTab({ id: "mobile-more", label: "More" }));
    act(() => {
      (latestMore().props.onOpenIncident as () => void)();
    });
    await waitFor(() => {
      if (latestIncidentSheet().latestIncident?.incidentId !== SECOND_INCIDENT_ID) {
        throw new Error("Expected persisted incident after reload");
      }
    });
    const renderedAr = renderIncidentSheetTexts(latestIncidentSheet()).join("\n");
    expect(renderedAr).toContain("تم حفظ آخر بلاغ");
    expect(renderedAr).toContain("عطل في المركبة - الخطورة: متوسطة");
    expect(renderedAr).not.toContain("Latest incident saved");
    expect(renderedAr).not.toContain("- severity");
    reloaded.unmount();
  });

  test("handles empty and error readback states cleanly on open without false confirmation errors", async () => {
    const emptyRpc = createLiveApiRpc(async () => ({
      data: { active_role: "driver", latest_incident: null },
      error: null,
    }));
    const emptyView = mountLiveShell("en-SA", emptyRpc);
    act(() => latestShell().tabs.onPressTab({ id: "mobile-more", label: "More" }));
    act(() => {
      (latestMore().props.onOpenIncident as () => void)();
    });
    await waitFor(() => {
      if (emptyRpc.mock.calls.filter(([name]) => name === "resolve_fieldops_latest_incident_v1").length < 1) {
        throw new Error("Expected latest incident RPC call");
      }
    });
    expect(latestIncidentSheet().latestIncident).toBeNull();
    expect(latestIncidentSheet().readbackError).toBeNull();
    emptyView.unmount();

    const errorClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const errorRpc = createLiveApiRpc(async () => ({
      data: null,
      error: { code: "500", message: "Synthetic readback failure" },
    }));
    const errorView = mountLiveShell("en-SA", errorRpc, "UTC", errorClient);
    act(() => latestShell().tabs.onPressTab({ id: "mobile-more", label: "More" }));
    act(() => {
      (latestMore().props.onOpenIncident as () => void)();
    });
    await waitFor(() => {
      if (errorRpc.mock.calls.filter(([name]) => name === "resolve_fieldops_latest_incident_v1").length < 1) {
        throw new Error("Expected failed latest incident RPC call");
      }
    });
    expect(latestIncidentSheet().latestIncident).toBeNull();
    expect(latestIncidentSheet().readbackError).toBeNull();
    errorView.unmount();
    errorClient.clear();
  });

  test("preview/showcase mode never fires resolve_fieldops_latest_incident_v1 and keeps latestIncident null", () => {
    mockLocale = "en-SA";
    mockTrees.length = 0;
    const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
    const view = render(React.createElement(MobileV2PreviewScreen));

    act(() => latestShell().tabs.onPressTab({ id: "mobile-more", label: "More" }));
    act(() => {
      (latestMore().props.onOpenIncident as () => void)();
    });

    expect(latestIncidentSheet().visible).toBe(true);
    expect(latestIncidentSheet().latestIncident).toBeNull();
    expect(latestIncidentSheet().readbackError).toBeNull();
    view.unmount();
  });

  test("passes resolved tenant incident policy types into supervisor Approvals in live mode (#1803)", async () => {
    const tenantPolicy = {
      version: 1,
      types: [
        {
          id: "gate_delay",
          label: "Gate delay",
          labels: { en: "Gate delay", ar: "تأخير البوابة" },
          icon: "alert",
          severity: "med",
          needs: ["statement"],
        },
      ],
    };
    const apiRpc = jest.fn(async (name: string) => {
      if (name === "resolve_mobile_incident_policy_v1") {
        return { data: [{ value: tenantPolicy }], error: null };
      }
      return { data: null, error: null };
    });
    const publicRpc = jest.fn(async (name: string) => {
      if (name === "resolve_mobile_attestation_policy") return { data: [], error: null };
      if (name === "resolve_fieldops_supervisor_queue_v1") {
        return {
          data: {
            supervisor_name: "Fixture supervisor",
            queue: [{
              id: "incident:10000000-0000-4000-8000-000000001803",
              kind: "incident",
              driver: "Fixture driver",
              ref: "INC-1803",
              atMs: 1_800_000_000_000,
              detail: "gate_delay · severity med · Gate locked",
            }],
            active_id: "incident:10000000-0000-4000-8000-000000001803",
            can_decide: true,
          },
          error: null,
        };
      }
      return { data: null, error: null };
    });

    const view = mountLiveShell("ar-SA", apiRpc, "UTC", undefined, "supervisor", publicRpc);
    act(() => latestShell().tabs.onPressTab({ id: "mobile-supervisor-today", label: "Approvals" }));

    await waitFor(() => {
      const sup = latestSupervisorScreen();
      if (!sup.incidentTypes?.some((t) => t.id === "gate_delay" && t.labels?.ar === "تأخير البوابة")) {
        throw new Error("Expected resolved tenant incident policy types on supervisor Approvals");
      }
    });
    expect(latestSupervisorScreen().incidentTypes).toEqual([
      {
        id: "gate_delay",
        label: "Gate delay",
        labels: { en: "Gate delay", ar: "تأخير البوابة" },
        icon: "alert",
        severity: "med",
        needs: ["statement"],
      },
    ]);
    view.unmount();
  });
});

describe("FieldOps incident sheet English and Arabic receipt copy (#1963)", () => {
  const baseIncident: MobileV2IncidentReadback = {
    incidentId: INCIDENT_ID,
    decisionLogId: DECISION_LOG_ID,
    typeId: "collision",
    severity: "high",
    statement: "تصادم جانبي عند البوابة",
    stopId: null,
    photoPath: null,
    submittedAt: SUBMITTED_AT,
  };

  function makeSheetProps(overrides: Partial<MobileV2IncidentSheetProps> = {}): MobileV2IncidentSheetProps {
    return {
      theme: MOBILE_V2_THEMES.light,
      locale: "en-SA",
      timeZone: "UTC",
      visible: true,
      onClose: () => undefined,
      types: MOBILE_V2_PREVIEW_INCIDENT_TYPES,
      selectedTypeId: null,
      photoCaptured: false,
      statement: "",
      onSelectType: () => undefined,
      onTogglePhoto: () => undefined,
      onStatementChange: () => undefined,
      onSubmit: () => undefined,
      latestIncident: baseIncident,
      ...overrides,
    };
  }

  test("renders localized English receipt with bidi-isolated IDs and 12-hour time", () => {
    const texts = renderIncidentSheetTexts(makeSheetProps({ locale: "en-SA" }));
    const joined = texts.join("\n");

    expect(texts).toContain("Latest incident saved");
    expect(texts).toContain("Accident - Severity: High");
    expect(texts).toContain(baseIncident.statement);
    expect(joined).toMatch(/Incident \u206811111111\u2069 - decision \u2068aaaaaaaa\u2069 - \u20681:20[\s\u202f]PM\u2069/);
  });

  test("renders localized Arabic receipt in ar-SA with Arabic-Indic time digits and zero raw English receipt literals", () => {
    const texts = renderIncidentSheetTexts(makeSheetProps({
      locale: "ar-SA",
      selectedTypeId: "collision",
      readbackError: "تم حفظ البلاغ، لكن التأكيد الأخير لم يتطابق بعد",
    }));
    const joined = texts.join("\n");

    expect(texts).toContain("تم حفظ آخر بلاغ");
    expect(texts).toContain("حادث مروري - الخطورة: مرتفعة");
    expect(texts).toContain("تم حفظ البلاغ، جارٍ التأكيد");
    expect(joined).toContain("البلاغ \u206811111111\u2069 - القرار \u2068aaaaaaaa\u2069 - \u2068١:٢٠ م\u2069");
    expect(joined).not.toContain("Latest incident saved");
    expect(joined).not.toContain("- severity");
    expect(joined).not.toContain("Incident saved, confirming");
    expect(joined).not.toContain("Report incident");

    // Excluding the synthetic hex IDs (11111111 / aaaaaaaa), no Latin words appear anywhere in Arabic.
    const withoutIds = texts.map((value) => value.replace(/11111111|aaaaaaaa/g, ""));
    expect(withoutIds.filter((value) => /[A-Za-z]{2,}/.test(value))).toEqual([]);
  });

  test("follows the FieldOps numeral policy for ar-AE (Latin time digits) and translates every severity level", () => {
    const uaeJoined = renderIncidentSheetTexts(makeSheetProps({
      locale: "ar-AE",
      latestIncident: { ...baseIncident, typeId: "complaint", severity: "low" },
    })).join("\n");
    expect(uaeJoined).toContain("شكوى عميل - الخطورة: منخفضة");
    expect(uaeJoined).toContain("\u20681:20 م\u2069");
    expect(uaeJoined).not.toMatch(/[٠-٩]/);

    const medEn = renderIncidentSheetTexts(makeSheetProps({
      locale: "en-SA",
      latestIncident: { ...baseIncident, typeId: "breakdown", severity: "med", submittedAt: null },
    })).join("\n");
    expect(medEn).toContain("Vehicle broke down - Severity: Medium");
    expect(medEn).toContain("\u2068Just now\u2069");

    const medAr = renderIncidentSheetTexts(makeSheetProps({
      locale: "ar-SA",
      latestIncident: { ...baseIncident, typeId: "breakdown", severity: "med", submittedAt: null },
    })).join("\n");
    expect(medAr).toContain("عطل في المركبة - الخطورة: متوسطة");
    expect(medAr).toContain("\u2068الآن\u2069");
    expect(medAr).not.toContain("Just now");
  });

  test("localizes tenant-defined bilingual incident types in the picker and receipt and keeps legacy single-label fallback (#1803)", () => {
    const tenantTypes = parseMobileV2IncidentTypeList({
      version: 1,
      types: [
        {
          id: "gate_delay",
          label: "Gate delay",
          labels: { en: "Gate delay", ar: "تأخير البوابة" },
          icon: "alert",
          severity: "med",
          needs: ["statement"],
        },
        {
          id: "legacy_dock",
          label: "Dock inspection",
          icon: "flag",
          severity: "low",
          needs: ["statement"],
        },
      ],
    });

    const enTexts = renderIncidentSheetTexts(makeSheetProps({
      locale: "en-SA",
      types: tenantTypes,
      latestIncident: { ...baseIncident, typeId: "gate_delay", severity: "med" },
    }));
    expect(enTexts).toContain("Gate delay");
    expect(enTexts).toContain("Report: Gate delay");
    expect(enTexts).toContain("Dock inspection");
    expect(enTexts).toContain("Gate delay - Severity: Medium");
    expect(enTexts).not.toContain("تأخير البوابة");

    const arTexts = renderIncidentSheetTexts(makeSheetProps({
      locale: "ar-SA",
      types: tenantTypes,
      latestIncident: { ...baseIncident, typeId: "gate_delay", severity: "med" },
    }));
    expect(arTexts).toContain("تأخير البوابة");
    expect(arTexts).toContain("الإبلاغ: تأخير البوابة");
    expect(arTexts).toContain("تأخير البوابة - الخطورة: متوسطة");
    expect(arTexts).not.toContain("Gate delay");
    // Legacy single-label custom type falls back safely to its configured label in Arabic.
    expect(arTexts).toContain("Dock inspection");

    const legacyArReceipt = renderIncidentSheetTexts(makeSheetProps({
      locale: "ar-SA",
      types: tenantTypes,
      latestIncident: { ...baseIncident, typeId: "legacy_dock", severity: "low" },
    }));
    expect(legacyArReceipt).toContain("Dock inspection - الخطورة: منخفضة");
  });
});
