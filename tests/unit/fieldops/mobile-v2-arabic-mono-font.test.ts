/** @jest-environment jsdom */
// #2143: the monospace stack has no Arabic glyphs, and its fallback spaces
// joined letters apart, so FieldOps renders Arabic words in the text font and
// keeps monospace only for the Latin id or code part of a mixed line. Checked
// on the shared rule, on Cash Drop, Supervisor Approvals, Returns and the
// manifest waybill line in ar-SA and ar-AE, and on every FieldOps file that
// uses the monospace font.
import * as fs from "node:fs";
import * as path from "node:path";
import * as React from "react";
import { cleanup, render } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import { AR_STRINGS } from "../../../apps/fieldops/src/i18n/strings-ar";
import { formatRelativeAge } from "../../../apps/fieldops/src/mobile-outbox-aging";
import { MobileV2CashDropScreen } from "../../../apps/fieldops/src/mobile-v2-cash-drop-screen";
import { MOBILE_V2_DEFAULT_DISPLAY_PREFS, localeDirectionDefault } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { MobileV2ManifestDetailScreen } from "../../../apps/fieldops/src/mobile-v2-manifest-detail-screen";
import { MobileV2ReturnsScreen } from "../../../apps/fieldops/src/mobile-v2-returns-screen";
import { MobileV2SupervisorScreen, type MobileV2SupervisorItem } from "../../../apps/fieldops/src/mobile-v2-supervisor-screen";
import {
  resolveFieldOpsInputStyle,
  resolveFieldOpsTextStyle,
  splitFieldOpsMonoChildren,
} from "../../../apps/fieldops/src/mobile-v2-text";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_FONT_MONO, MOBILE_V2_FONT_SANS, MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => ({
  ...jest.requireActual("react-native-web"),
  BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
}));
// The app code must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock(require.resolve("expo-camera", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops/src")] }), () => ({
  CameraView: () => null,
  useCameraPermissions: () => [null, jest.fn()],
}));
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock("../../../apps/fieldops/src/mobile-reduced-motion", () => ({
  useReducedMotion: () => true,
}));

const theme = MOBILE_V2_THEMES.light;
const NOW = 1_800_000_000_000;
const ARABIC_WORD = /[ؠ-ي]{2}/;
// Literal font stacks, written apart from the theme tokens: the text font and the monospace font.
// The text font as react-native-web renders it: the theme stack "Geist, Inter, System, -apple-system,
// BlinkMacSystemFont, 'Segoe UI', sans-serif" with its `System` keyword replaced by the web system stack
// and every entry joined by a plain comma.
const TEXT_FONT: string =
  "Geist,Inter,-apple-system,BlinkMacSystemFont,\"Segoe UI\",Roboto,Helvetica,Arial,sans-serif,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif";
const MONO = /Geist Mono/;
const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

beforeEach(() => {
  jest.spyOn(Date, "now").mockReturnValue(NOW);
});

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

/** The font family a text node renders in: the nearest inline font family on its element or an ancestor. */
function fontOf(node: Node): string {
  for (let el = node.parentElement; el !== null; el = el.parentElement) {
    if (el.style.fontFamily !== "") return el.style.fontFamily;
  }
  return "";
}

function textNodes(container: HTMLElement, match: (text: string) => boolean): Node[] {
  const nodes: Node[] = [];
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (match(node.textContent ?? "")) nodes.push(node);
  }
  return nodes;
}

/** Each node renders in the literal text font. */
function expectTextFont(nodes: ReadonlyArray<Node>): void {
  expect(nodes.length).toBeGreaterThan(0);
  for (const node of nodes) {
    expect({ text: node.textContent, font: fontOf(node) }).toEqual({ text: node.textContent, font: TEXT_FONT });
  }
}

/** No text node holding an Arabic word anywhere on the screen renders in the monospace stack. */
function expectNoArabicInMono(container: HTMLElement): void {
  const arabic = textNodes(container, (text) => ARABIC_WORD.test(text));
  expect(arabic.length).toBeGreaterThan(0);
  for (const node of arabic) {
    expect({ text: node.textContent, mono: MONO.test(fontOf(node)) }).toEqual({ text: node.textContent, mono: false });
  }
}

/** The node that holds exactly `text` renders in the monospace stack. */
function expectMonoNode(container: HTMLElement, text: string): void {
  const nodes = textNodes(container, (value) => value === text);
  expect(nodes.length).toBeGreaterThan(0);
  for (const node of nodes) expect(fontOf(node)).toMatch(MONO);
}

function withTheme(locale: string, child: React.ReactElement) {
  return render(React.createElement(MobileV2ThemeProvider, {
    storage,
    initialPrefs: { ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale, direction: localeDirectionDefault(locale) },
    children: child,
  }));
}

describe("FieldOps Arabic words never render in the monospace font (#2143)", () => {
  test("the shared rule moves a monospace run with Arabic words to the text font", () => {
    const mono = { fontSize: 11, fontFamily: MOBILE_V2_FONT_MONO };
    expect(resolveFieldOpsTextStyle(mono, "قبل دقيقة واحدة")).toEqual({ fontSize: 11, fontFamily: MOBILE_V2_FONT_SANS, letterSpacing: 0 });
    // A style array keeps its entries and ends with the Arabic override.
    expect(resolveFieldOpsTextStyle([mono, null], ["٢ ", "طردان"])).toEqual([mono, null, { letterSpacing: 0, fontFamily: MOBILE_V2_FONT_SANS }]);
    // Latin codes keep the monospace run as it is; single unjoined letters (currency symbols) keep its font.
    expect(resolveFieldOpsTextStyle(mono, "a5b83efa")).toBe(mono);
    expect(resolveFieldOpsTextStyle(mono, "70 د.ب")).toEqual({ ...mono, letterSpacing: 0 });
    // A text-font run keeps its font and only drops the tracking.
    const sans = { fontFamily: MOBILE_V2_FONT_SANS, letterSpacing: 0.6 };
    expect(resolveFieldOpsTextStyle(sans, "طردان")).toEqual({ fontFamily: MOBILE_V2_FONT_SANS, letterSpacing: 0 });
    // An input follows what it shows: its placeholder while empty, else its value.
    expect(resolveFieldOpsInputStyle(mono, "", AR_STRINGS.damageHold.scanOrType)).toMatchObject({ fontFamily: MOBILE_V2_FONT_SANS });
    expect(resolveFieldOpsInputStyle(mono, "PCL-1", AR_STRINGS.damageHold.scanOrType)).toBe(mono);
    expect(resolveFieldOpsInputStyle(mono, "", "DRV-…")).toBe(mono);
  });

  test("a mixed line keeps only its Latin id and code words and nested runs monospace", () => {
    const code = (content: React.ReactNode) => React.createElement("code", null, content);
    const shape = (out: React.ReactNode[]) => out.map((child) => {
      if (typeof child === "string" || typeof child === "number") return child;
      const content = (child as React.ReactElement<{ readonly children: React.ReactNode }>).props.children;
      return React.isValidElement(content) ? "<code><b/></code>" : `<code>${String(content)}</code>`;
    });
    const children = ["تم حفظ القرار \u2068a5b83efa\u2069 · الآن ", 3, React.createElement("b", { key: "x" }, "Z")];
    // A number child stays its own text node, in the text font.
    expect(shape(splitFieldOpsMonoChildren(children, code))).toEqual(["تم حفظ القرار \u2068", "<code>a5b83efa</code>", "\u2069 · الآن ", 3, "<code><b/></code>"]);
    // Numbers in either digit system and punctuation stay with the Arabic words in the text font.
    expect(shape(splitFieldOpsMonoChildren("\u2068٢ طردان\u2069 · RTO-5521", code))).toEqual(["\u2068٢ طردان\u2069 · ", "<code>RTO-5521</code>"]);
    expect(splitFieldOpsMonoChildren("\u20682 طردان\u2069 · 7740", code)).toEqual(["\u20682 طردان\u2069 · 7740"]);
  });

  test.each(["ar-SA", "ar-AE"])("the %s cash drop decision line shows its Arabic words in the text font and the decision id in monospace", (locale) => {
    const view = render(React.createElement(MobileV2CashDropScreen, {
      theme, locale, expectedSar: 5, countedSar: null, supervisorName: "", safeLocation: "",
      lastDrop: { decisionLogId: "a5b83efa-0000-4000-8000-000000000001", state: "balanced", submittedAt: null, currency: "SAR", expectedSar: 5, actualSar: 5, varianceSar: 0 },
      onCountedChange: jest.fn(), onSupervisorChange: jest.fn(),
    }));
    const prefix = AR_STRINGS.codLedgerCard.decisionSaved.split("{id}")[0].trim();
    expectTextFont(textNodes(view.container, (text) => text.includes(prefix)));
    expectMonoNode(view.container, "a5b83efa");
    expectNoArabicInMono(view.container);
  });

  test.each(["ar-SA", "ar-AE"])("the %s Supervisor Approvals relative time shows in the text font and the reference stays monospace", (locale) => {
    const item: MobileV2SupervisorItem = {
      id: "incident:10000000-0000-4000-8000-000000000001",
      kind: "incident",
      driver: "Fixture driver",
      ref: "INC-fixture",
      atMs: NOW - 60_000,
      detail: "Fixture incident",
    };
    const view = render(React.createElement(MobileV2SupervisorScreen, {
      theme, locale, timeZone: null, supervisorName: "Fixture supervisor", activeId: item.id, queue: [item], forceLayout: "stack",
    }));
    const age = formatRelativeAge(60_000, locale, null);
    expect(age).toMatch(ARABIC_WORD);
    expectTextFont(textNodes(view.container, (text) => text.trim() === age));
    expectMonoNode(view.container, "INC-fixture");
    expectNoArabicInMono(view.container);
  });

  test.each(["ar-SA", "ar-AE"])("the %s Returns count line shows its Arabic words in the text font and the return id in monospace", (locale) => {
    const view = withTheme(locale, React.createElement(MobileV2ReturnsScreen, {
      theme,
      locale,
      failed: [],
      returned: [{ id: "RTO-5521", stopId: "100", customer: "خالد الحربي", parcels: 2 }],
      codCollected: 0,
      currency: "SAR",
      onMarkReturned: jest.fn(),
    }));
    // The count line is the nearest element around the return id that also holds an Arabic word.
    const id = textNodes(view.container, (text) => text.includes("RTO-5521"));
    expect(id.length).toBeGreaterThan(0);
    let line = id[0].parentElement;
    while (line !== null && !ARABIC_WORD.test(line.textContent ?? "")) line = line.parentElement;
    expect(line).not.toBeNull();
    expectTextFont(textNodes(line as HTMLElement, (text) => ARABIC_WORD.test(text)));
    expectMonoNode(view.container, "RTO-5521");
    expectNoArabicInMono(view.container);
  });

  test.each(["ar-SA", "ar-AE"])("the %s manifest waybill line keeps a digits-only id in the text font with its Arabic words", (locale) => {
    const view = withTheme(locale, React.createElement(MobileV2ManifestDetailScreen, {
      theme,
      locale,
      manifestId: "7740",
      originMerchant: "متجر ليلى",
      originCity: "الرياض",
      waybillId: "7740",
      lines: [],
    }));
    const sealed = AR_STRINGS.manifestDetailScreen.waybillSealedAtHub.replace("{waybillId}", "").replace(/^[\s·]+/, "").trim();
    const nodes = textNodes(view.container, (text) => text.includes("7740") && text.includes(sealed));
    expectTextFont(nodes);
    for (const node of nodes) expect(fontOf(node)).not.toMatch(MONO);
    expectNoArabicInMono(view.container);
  });

  const root = path.resolve(__dirname, "../../../apps/fieldops/src");
  const files = (fs.readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith(".tsx"));
  const monoFiles = files.filter((file) => fs.readFileSync(path.join(root, file), "utf8").includes("MOBILE_V2_FONT_MONO"));

  test("every FieldOps file that uses the monospace font renders the FieldOps Text", () => {
    const offenders = monoFiles.filter((file) => {
      const source = fs.readFileSync(path.join(root, file), "utf8");
      const nativeImport = /import\s*\{([^}]*)\}\s*from\s*"react-native";/.exec(source)?.[1] ?? "";
      const bareText = /(^|[\s,])Text(\s*,|\s*$)/.test(nativeImport);
      const unwrapped = /\bText as NativeText\b/.test(nativeImport) && !source.includes("const Text = createFieldOpsText(NativeText);");
      return bareText || unwrapped;
    });
    expect(monoFiles.length).toBeGreaterThan(40);
    expect(offenders).toEqual([]);
  });

  test("every monospace FieldOps text input resolves its style through the shared input rule", () => {
    // Sign-in is a critical path changed only with review; its inputs show only Latin ids and digits.
    const LATIN_ONLY_INPUTS = new Set(["mobile-v2-login-screen.tsx"]);
    expect(AR_STRINGS.login.employeeIdPlaceholder).not.toMatch(ARABIC_WORD);
    const offenders: string[] = [];
    for (const file of monoFiles) {
      if (LATIN_ONLY_INPUTS.has(file)) continue;
      const source = fs.readFileSync(path.join(root, file), "utf8");
      // A JSX element opens with an attribute (`<TextInput value=...`); a type argument (`useRef<TextInput>`) does not.
      for (const tag of source.match(/<TextInput\s+[A-Za-z]+=[\s\S]*?\/>/g) ?? []) {
        if (tag.includes("MOBILE_V2_FONT_MONO") && !tag.includes("resolveFieldOpsInputStyle(")) offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});
