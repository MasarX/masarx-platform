/** @jest-environment jsdom */
// #1968: FieldOps Outbox / Sync Queue screen localizes every visible label,
// accessible name, empty state, write kind, retry count, timestamp, and status
// chip in English and Arabic with locale-appropriate digits, and renders a
// non-interactive connectivity indicator when no toggle handler is provided.
import * as React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import {
  AR_STRINGS,
  EN_STRINGS,
  resolveDirectionForLocale,
  resolveLocaleCode,
} from "../../../apps/fieldops/src/i18n";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  type MobileV2LocaleCode,
} from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import {
  MobileV2SyncQueueScreen,
  type MobileV2SyncConnectivity,
  type MobileV2SyncEntry,
  type MobileV2SyncEntryKind,
  type MobileV2SyncEntryStatus,
} from "../../../apps/fieldops/src/mobile-v2-sync-queue-screen";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(
  require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }),
  () => jest.requireActual("react"),
);
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});

const theme = MOBILE_V2_THEMES.light;
const FIXED_AT_MS = Date.parse("2026-05-27T10:15:00.000Z");
const TIME_ZONE = "Asia/Riyadh";
const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

const ALL_KINDS: ReadonlyArray<MobileV2SyncEntryKind> = [
  "stop.update",
  "pod.commit",
  "stop.failed",
  "cash.drop",
  "comm.send",
  "receive.scan",
  "other",
];

const ALL_STATUSES: ReadonlyArray<MobileV2SyncEntryStatus> = [
  "queued",
  "retrying",
  "sent",
  "failed",
];

function buildEntries(stopPrefix: string): ReadonlyArray<MobileV2SyncEntry> {
  return ALL_KINDS.map((kind, index) => ({
    id: `entry-${index + 1}`,
    kind,
    stopId: `${stopPrefix}-${index + 1}`,
    atMs: FIXED_AT_MS,
    status: ALL_STATUSES[index % ALL_STATUSES.length]!,
    retryCount: index === 1 ? 2 : index === 3 ? 47 : 0,
  }));
}

function renderIn(locale: string, child: React.ReactElement) {
  return render(
    React.createElement(MobileV2ThemeProvider, {
      storage,
      initialPrefs: {
        ...MOBILE_V2_DEFAULT_DISPLAY_PREFS,
        locale: locale as MobileV2LocaleCode,
        direction: resolveDirectionForLocale(resolveLocaleCode(locale)),
      },
      children: child,
    }),
  );
}

function collectVisibleAndAccessibleText(): string[] {
  const values: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    values.push(node.textContent ?? "");
  }
  for (const el of Array.from(document.body.querySelectorAll("[aria-label]"))) {
    values.push(el.getAttribute("aria-label") ?? "");
  }
  return values;
}

function untranslatedLatin(): string[] {
  return collectVisibleAndAccessibleText().filter((value) => /[A-Za-z]{2,}/.test(value));
}

afterEach(cleanup);

describe("FieldOps V2 Outbox / Sync Queue screen localization (#1968)", () => {
  test.each([
    ["en-SA", EN_STRINGS.outbox, "ltr", false],
    ["ar-SA", AR_STRINGS.outbox, "rtl", true],
    ["ar-AE", AR_STRINGS.outbox, "rtl", true],
  ] as const)("renders localized empty state in %s", (locale, copy, dir, assertNoLatin) => {
    const view = renderIn(
      locale,
      React.createElement(MobileV2SyncQueueScreen, {
        theme,
        locale,
        timeZone: TIME_ZONE,
        queue: [],
        connectivity: "online",
        lastSyncMs: null,
        onFlushNow: jest.fn(),
      }),
    );

    const joined = collectVisibleAndAccessibleText().join(" ");
    expect(joined).toContain(copy.emptyTitle);
    expect(joined).toContain(copy.emptySyncedBody);
    expect(joined).toContain(copy.flushNow);
    expect(joined).toContain(copy.flushNowA11y);
    expect(joined).toContain(copy.connectivity.online);
    expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);
    if (assertNoLatin) {
      expect(untranslatedLatin()).toEqual([]);
    }
  });

  test.each([
    ["en-SA", EN_STRINGS.outbox, "2", "47", "1:15 PM", false, false],
    ["ar-SA", AR_STRINGS.outbox, "٢", "٤٧", "١:١٥ م", true, false],
    ["ar-AE", AR_STRINGS.outbox, "2", "47", "1:15 م", true, true],
  ] as const)(
    "renders all write kinds, statuses, retry counts and times in %s",
    (locale, copy, retry2, retry47, expectedTime, assertNoLatin, assertLatinDigits) => {
      // Numeric stop prefix keeps zero Latin letters in Arabic checks and zero Arabic-Indic digits in ar-AE.
      const entries = buildEntries(assertNoLatin ? "10" : "STP");
      renderIn(
        locale,
        React.createElement(MobileV2SyncQueueScreen, {
          theme,
          locale,
          timeZone: TIME_ZONE,
          queue: entries,
          connectivity: "offline",
          lastSyncMs: FIXED_AT_MS,
          onFlushNow: jest.fn(),
        }),
      );

      const joined = collectVisibleAndAccessibleText().join(" ");
      for (const kindLabel of Object.values(copy.writeKinds)) {
        expect(joined).toContain(kindLabel);
      }
      for (const status of ALL_STATUSES) {
        expect(joined).toContain(copy.entryStatuses[status]);
      }
      expect(joined).toContain(copy.retryCount.replace("{count}", retry2));
      expect(joined).toContain(copy.retryCount.replace("{count}", retry47));
      expect(joined).toContain(expectedTime);
      expect(joined).toContain(copy.connectivity.offline);
      expect(joined).toContain(copy.flushNow);
      expect(joined).toContain(copy.flushNowA11y);

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      }
      if (assertLatinDigits) {
        expect(joined).not.toMatch(/[٠-٩]/);
      }
    },
  );

  test("preserves Latin stop identifiers with bidi isolation in Arabic", () => {
    renderIn(
      "ar-SA",
      React.createElement(MobileV2SyncQueueScreen, {
        theme,
        locale: "ar-SA",
        timeZone: TIME_ZONE,
        queue: [
          {
            id: "sq-bidi",
            kind: "pod.commit",
            stopId: "MX-2026-0042",
            atMs: FIXED_AT_MS,
            status: "queued",
            retryCount: 1,
          },
        ],
        connectivity: "online",
        lastSyncMs: null,
        onFlushNow: jest.fn(),
      }),
    );

    const text = document.body.textContent ?? "";
    expect(text).toContain("\u2068MX-2026-0042\u2069");
    expect(text).toContain(AR_STRINGS.outbox.writeKinds.podCommit);
    expect(text).toContain(AR_STRINGS.outbox.retryCount.replace("{count}", "١"));
    expect(text).toContain(AR_STRINGS.outbox.entryStatuses.queued);
  });

  test.each([
    ["en-SA", EN_STRINGS.outbox],
    ["ar-SA", AR_STRINGS.outbox],
  ] as const)(
    "renders connectivity as a non-interactive indicator when onToggleConnectivity is omitted (%s)",
    (locale, copy) => {
      const onFlushNow = jest.fn();
      for (const state of ["online", "offline", "syncing"] as ReadonlyArray<MobileV2SyncConnectivity>) {
        cleanup();
        renderIn(
          locale,
          React.createElement(MobileV2SyncQueueScreen, {
            theme,
            locale,
            timeZone: TIME_ZONE,
            queue: [],
            connectivity: state,
            lastSyncMs: null,
            onFlushNow,
          }),
        );

        const buttons = screen.getAllByRole("button");
        expect(buttons).toHaveLength(1);
        expect(buttons[0]?.getAttribute("aria-label")).toBe(copy.flushNowA11y);

        const statusLabel = copy.connectivity[state];
        const expectedStatusA11y = copy.connectivityStatusA11y.replace("{status}", statusLabel);
        const indicator = document.body.querySelector(`[aria-label="${expectedStatusA11y}"]`);
        expect(indicator).not.toBeNull();
        expect(indicator?.getAttribute("role")).not.toBe("button");
        expect(indicator?.textContent).toContain(statusLabel);

        fireEvent.click(buttons[0]!);
      }
      expect(onFlushNow).toHaveBeenCalledTimes(3);
    },
  );

  test.each([
    ["en-SA", EN_STRINGS.outbox],
    ["ar-SA", AR_STRINGS.outbox],
  ] as const)(
    "renders connectivity as an interactive toggle button with localized label when onToggleConnectivity is provided (%s)",
    (locale, copy) => {
      const onToggleConnectivity = jest.fn();
      const onFlushNow = jest.fn();
      renderIn(
        locale,
        React.createElement(MobileV2SyncQueueScreen, {
          theme,
          locale,
          timeZone: TIME_ZONE,
          queue: [],
          connectivity: "online",
          lastSyncMs: null,
          onToggleConnectivity,
          onFlushNow,
        }),
      );

      const buttons = screen.getAllByRole("button");
      expect(buttons).toHaveLength(2);
      const toggleA11y = copy.toggleConnectivityA11y.replace("{status}", copy.connectivity.online);
      const toggleButton = screen.getByRole("button", { name: toggleA11y });
      expect(toggleButton.textContent).toContain(copy.connectivity.online);

      fireEvent.click(toggleButton);
      expect(onToggleConnectivity).toHaveBeenCalledTimes(1);
      expect(onFlushNow).not.toHaveBeenCalled();
    },
  );
});
