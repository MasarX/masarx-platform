// #940: the list state view takes its default loading, error and retry text from the
// FieldOps catalog for the locale its caller passes, so a caller that passes no text
// never shows untranslated copy. Caller text still wins. The view stays a pure render
// function: it is checked both as a plain call and through the React renderer.
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { getFieldOpsStrings } from "../../../apps/fieldops/src/i18n";
import {
  MobileV2ListStateView,
  type MobileV2ListStateViewProps,
} from "../../../apps/fieldops/src/mobile-v2-list-state-view";
import { MobileV2StopDetailStateView } from "../../../apps/fieldops/src/mobile-v2-stop-detail-state-view";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock("react-native-svg", () => {
  const empty = () => null;
  return { __esModule: true, default: empty, Circle: empty, Path: empty, Rect: empty };
});
// The view must share the static renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));

function viewProps(locale: string, props: Partial<MobileV2ListStateViewProps> = {}): MobileV2ListStateViewProps {
  return {
    theme: MOBILE_V2_THEMES.hivis,
    locale,
    isLoading: false,
    isError: true,
    onRetry: () => undefined,
    children: null,
    ...props,
  };
}

function render(locale: string, props: Partial<MobileV2ListStateViewProps> = {}): string {
  return renderToStaticMarkup(React.createElement(MobileV2ListStateView, viewProps(locale, props)));
}

// Shallow walk of a plain call's element tree: every string in children and in
// string props (such as accessibilityLabel), without rendering nested components.
function shallowStrings(node: unknown): string[] {
  if (typeof node === "string") return [node];
  if (Array.isArray(node)) return node.flatMap(shallowStrings);
  if (node === null || typeof node !== "object" || !("props" in node)) return [];
  return Object.values((node as { props: Record<string, unknown> }).props).flatMap(shallowStrings);
}

describe("MobileV2ListStateView default text", () => {
  test.each([
    ["ar-SA", "ar"],
    ["en-SA", "en"],
  ] as const)("error state with no text props uses the %s catalog", (locale, catalog) => {
    const strings = getFieldOpsStrings(catalog);
    const html = render(locale);
    expect(html).toContain(strings.listState.errorTitle);
    expect(html).toContain(strings.listState.errorMessage);
    expect(html).toContain(`>${strings.liveReads.retry}<`);
    expect(html).toContain(`aria-label="${strings.listState.retryAccessibility}"`);
  });

  test.each([
    ["ar-SA", "ar"],
    ["en-SA", "en"],
  ] as const)("a plain call with locale %s returns the %s catalog text", (locale, catalog) => {
    const strings = getFieldOpsStrings(catalog);
    const errorText = shallowStrings(MobileV2ListStateView(viewProps(locale)));
    expect(errorText).toEqual(expect.arrayContaining([
      strings.listState.errorTitle,
      strings.listState.errorMessage,
      strings.liveReads.retry,
      strings.listState.retryAccessibility,
    ]));
    const loadingText = shallowStrings(MobileV2ListStateView(viewProps(locale, { isLoading: true })));
    expect(loadingText).toEqual(expect.arrayContaining([strings.listState.loading, strings.listState.loadingDetail]));
  });

  test("loading state uses the Arabic catalog", () => {
    const strings = getFieldOpsStrings("ar");
    const html = render("ar-SA", { isLoading: true });
    expect(html).toContain(strings.listState.loading);
    expect(html).toContain(strings.listState.loadingDetail);
  });

  test("caller text wins over the catalog defaults", () => {
    const html = render("ar-SA", { errorTitle: "Caller title", errorMessage: "Caller message", retryLabel: "Caller retry" });
    expect(html).toContain("Caller title");
    expect(html).toContain("Caller message");
    expect(html).toContain('aria-label="Caller retry"');
    expect(html).not.toContain(getFieldOpsStrings("ar").listState.errorTitle);
  });
});

// The stop and proof tabs reach the view through this wrapper, so it must forward the locale.
describe("MobileV2StopDetailStateView default text", () => {
  function wrapperText(locale: string, catalog: "ar" | "en", rpc: { isLoading: boolean; isError: boolean }): string[] {
    const strings = getFieldOpsStrings(catalog);
    const wrapper = MobileV2StopDetailStateView({
      theme: MOBILE_V2_THEMES.hivis,
      locale,
      rpc: { ...rpc, data: undefined, refetch: async () => undefined },
      strings: strings.liveReads,
      errorMessage: strings.liveReads.stopLoadFailed,
      onOpenRoute: () => undefined,
      children: null,
    });
    const inner = wrapper.type as (props: unknown) => React.ReactNode;
    return shallowStrings(inner(wrapper.props));
  }

  test.each([
    ["ar-SA", "ar"],
    ["en-SA", "en"],
  ] as const)("loading with locale %s uses the %s catalog", (locale, catalog) => {
    const strings = getFieldOpsStrings(catalog);
    expect(wrapperText(locale, catalog, { isLoading: true, isError: false }))
      .toEqual(expect.arrayContaining([strings.listState.loading, strings.listState.loadingDetail]));
  });

  test.each([
    ["ar-SA", "ar"],
    ["en-SA", "en"],
  ] as const)("a read error with locale %s uses the %s catalog title", (locale, catalog) => {
    const strings = getFieldOpsStrings(catalog);
    expect(wrapperText(locale, catalog, { isLoading: false, isError: true }))
      .toEqual(expect.arrayContaining([strings.listState.errorTitle, strings.liveReads.stopLoadFailed, strings.liveReads.retry]));
  });
});
