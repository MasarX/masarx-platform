const mockPush = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
}));

jest.mock("../../packages/ui/src/clipboard", () => ({
  copyTextToClipboard: jest.fn(),
}));

jest.mock("../../packages/ui/src/read-registry-client", () => ({
  useReadRegistry: () => ({ data: null }),
}));

import * as React from "react";
import { fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { unwrapMessagesImport } from "@masarx/config";
import * as uiEnRaw from "../../packages/config/messages/en.json";
import * as uiArRaw from "../../packages/config/messages/ar.json";
import * as portalEnRaw from "../../apps/portal/messages/en.json";
import * as portalArRaw from "../../apps/portal/messages/ar.json";
import { copyTextToClipboard } from "../../packages/ui/src/clipboard";
import { ContextNoticeDiagnostics } from "../../packages/ui/src/context-notice-diagnostics";
import { ContextStrip } from "../../packages/ui/src/context-strip";
import { CopyFieldButton } from "../../packages/ui/src/detail/copy-field-button";
import { focusRingClasses } from "../../packages/ui/src/form-classes";
import { createUiTranslator } from "../../packages/ui/src/i18n";
import { FilterChips, type ChipItem } from "../../packages/ui/src/table/filter-chips";
import { TableToolbar } from "../../packages/ui/src/table/toolbar";
import { TrackingSearchForm } from "../../packages/ui/src/tracking-search-form";
import { createWorkflowRunProvenanceLabels } from "../../packages/ui/src/workflow-run-provenance-labels";
import { WorkflowRunProvenancePanel } from "../../packages/ui/src/workflow-run-provenance-panel";
import { renderWithIntl } from "./test-utils";
import { THEMES, contrast, rgb, tokenOf } from "./ui-token-contrast";

type Tree = { [key: string]: string | Tree };
type MessagesImport = Tree | { default: Tree };

const mockedCopy = copyTextToClipboard as unknown as jest.Mock;
const uiEn = unwrapMessagesImport(uiEnRaw as MessagesImport) as Tree;
const uiAr = unwrapMessagesImport(uiArRaw as MessagesImport) as Tree;
const portalEn = unwrapMessagesImport(portalEnRaw as MessagesImport) as Tree;
const portalAr = unwrapMessagesImport(portalArRaw as MessagesImport) as Tree;

const FOCUS_RING_TOKENS = focusRingClasses.split(/\s+/);
const TAILWIND_SCALE_PX: Record<string, number> = {
  "6": 24,
  "7": 28,
  "8": 32,
  "9": 36,
  "10": 40,
  "11": 44,
  "12": 48,
};

function parseDimensionPx(tokens: string[], axis: "h" | "w", prefix = ""): number | null {
  let resolved: number | null = null;
  const pxPattern = new RegExp(`^${prefix}(?:min-)?${axis}-\\[(\\d+)px\\]$`);
  const scalePattern = new RegExp(`^${prefix}(?:min-)?${axis}-(\\d+)$`);
  for (const token of tokens) {
    const pxMatch = token.match(pxPattern);
    if (pxMatch) {
      resolved = Number(pxMatch[1]);
      continue;
    }
    const scaleMatch = token.match(scalePattern);
    if (scaleMatch && scaleMatch[1] && TAILWIND_SCALE_PX[scaleMatch[1]] !== undefined) {
      resolved = TAILWIND_SCALE_PX[scaleMatch[1]]!;
    }
  }
  return resolved;
}

function expectTargetSize(
  element: HTMLElement,
  expected: { phoneMin: number; desktopMin: number }
) {
  const tokens = element.className.split(/\s+/).filter(Boolean);
  const phoneHeight = parseDimensionPx(tokens, "h");
  const phoneWidth = parseDimensionPx(tokens, "w");
  const desktopHeight = parseDimensionPx(tokens, "h", "sm:") ?? phoneHeight;
  const desktopWidth = parseDimensionPx(tokens, "w", "sm:") ?? phoneWidth;

  expect(phoneHeight).toBeGreaterThanOrEqual(expected.phoneMin);
  expect(phoneWidth).toBeGreaterThanOrEqual(expected.phoneMin);
  expect(desktopHeight).toBeGreaterThanOrEqual(expected.desktopMin);
  expect(desktopWidth).toBeGreaterThanOrEqual(expected.desktopMin);
  expect(desktopHeight).toBeGreaterThanOrEqual(24);
  expect(desktopWidth).toBeGreaterThanOrEqual(24);
}

function expectSharedFocusRing(element: HTMLElement) {
  const tokens = new Set(element.className.split(/\s+/).filter(Boolean));
  for (const ringToken of FOCUS_RING_TOKENS) {
    expect(tokens.has(ringToken)).toBe(true);
  }
}

function expectThemeTextContrast(element: HTMLElement) {
  const fgToken = tokenOf(element.className, "text");
  for (const [theme, vars] of Object.entries(THEMES)) {
    const fg = rgb(fgToken, vars);
    const paperRatio = contrast(fg, rgb("--ui-paper", vars));
    const surfaceRatio = contrast(fg, rgb("--ui-surface", vars));
    expect({ theme, paperOk: paperRatio >= 4.5, surfaceOk: surfaceRatio >= 4.5 }).toEqual({
      theme,
      paperOk: true,
      surfaceOk: true,
    });
  }
}

describe("Portal tracking and shared inline Clear/Copy button target sizes (#434)", () => {
  const originalLocale = process.env.NEXT_PUBLIC_LOCALE;

  beforeEach(() => {
    mockPush.mockReset();
    mockedCopy.mockReset();
    mockedCopy.mockResolvedValue(true);
  });

  afterEach(() => {
    if (originalLocale === undefined) {
      delete process.env.NEXT_PUBLIC_LOCALE;
    } else {
      process.env.NEXT_PUBLIC_LOCALE = originalLocale;
    }
  });

  describe.each([
    {
      locale: "en",
      dir: "ltr",
      messages: { ...uiEn, ...portalEn },
      clearLabel: "Clear",
      searchLabel: "Search",
      resourceLabel: "Resource",
      copyDiagnosticsName: "Copy Resource",
      copyContextName: "Copy Settings",
      detailsButtonName: "Details",
      provenanceCopyLabel: "Copy",
      provenanceFieldLabel: "Tracking key",
      clearAllLabel: "Clear all",
      removeChipAria: "Remove filter",
      searchClearAria: "Clear search",
      copyFieldAria: "Copy Tracking number",
    },
    {
      locale: "ar",
      dir: "rtl",
      messages: { ...uiAr, ...portalAr },
      clearLabel: "مسح",
      searchLabel: "بحث",
      resourceLabel: "المورد",
      copyDiagnosticsName: "نسخ المورد",
      copyContextName: "نسخ الإعدادات",
      detailsButtonName: "التفاصيل",
      provenanceCopyLabel: "نسخ",
      provenanceFieldLabel: "مفتاح التتبع",
      clearAllLabel: "مسح الكل",
      removeChipAria: "إزالة التصفية",
      searchClearAria: "مسح البحث",
      copyFieldAria: "نسخ رقم التتبع",
    },
  ] as const)(
    "$locale ($dir) desktop and phone targets",
    ({
      locale,
      dir,
      messages,
      clearLabel,
      searchLabel,
      resourceLabel,
      copyDiagnosticsName,
      copyContextName,
      detailsButtonName,
      provenanceCopyLabel,
      provenanceFieldLabel,
      clearAllLabel,
      removeChipAria,
      searchClearAria,
      copyFieldAria,
    }) => {
      beforeEach(() => {
        process.env.NEXT_PUBLIC_LOCALE = locale;
      });

      it("gives the TrackingSearchForm Clear button a 44x44 px shared Button target, focus ring, and valid contrast", async () => {
        const user = userEvent.setup();
        renderWithIntl(
          <div dir={dir}>
            <TrackingSearchForm
              actionHref="/portal/tracking"
              defaultValue="ZZTEST000000"
              paramKey="tracking_number"
              searchLabel={searchLabel}
              clearLabel={clearLabel}
              testIdPrefix="portal-tracking"
            />
          </div>,
          { locale, messages }
        );

        const clearButton = screen.getByTestId("portal-tracking-clear");
        expect(clearButton).toHaveAttribute("type", "button");
        expect(clearButton).toHaveTextContent(clearLabel);
        expectTargetSize(clearButton, { phoneMin: 44, desktopMin: 44 });
        expectSharedFocusRing(clearButton);
        expectThemeTextContrast(clearButton);

        await user.click(clearButton);
        expect(mockPush).toHaveBeenCalledWith("/portal/tracking");
      });

      it("gives ContextNoticeDiagnostics Copy button and summary accessible hit areas and copies the value", async () => {
        const user = userEvent.setup();
        const { container } = renderWithIntl(
          <div dir={dir}>
            <ContextNoticeDiagnostics
              entries={[
                {
                  label: resourceLabel,
                  value: "shipments",
                  copyValue: "shipments",
                  monospace: true,
                },
              ]}
              testId="portal-tracking-diagnostics"
            />
          </div>,
          { locale, messages }
        );

        const summary = container.querySelector("summary");
        expect(summary).not.toBeNull();
        expect(summary!).toHaveClass("py-1.5");
        expectSharedFocusRing(summary as HTMLElement);

        const copyButton = screen.getByRole("button", { name: copyDiagnosticsName });
        expectTargetSize(copyButton, { phoneMin: 44, desktopMin: 36 });
        expectSharedFocusRing(copyButton);
        expectThemeTextContrast(copyButton);

        await user.click(copyButton);
        expect(mockedCopy).toHaveBeenCalledWith("shipments");
      });

      it("gives ContextStrip inline and details-modal Copy buttons 44px phone / 36px desktop targets", () => {
        renderWithIntl(
          <div dir={dir}>
            <ContextStrip
              settingsResolutionId="settings-1"
              scopeType="tenant"
              scopeId="tenant-1"
              details={[
                {
                  labelKey: "details.scopeId",
                  value: "tenant-1",
                  copyValue: "tenant-1",
                  monospace: true,
                },
              ]}
            />
          </div>,
          { locale, messages }
        );

        const inlineCopyButton = screen.getByRole("button", { name: copyContextName });
        expectTargetSize(inlineCopyButton, { phoneMin: 44, desktopMin: 36 });
        expectSharedFocusRing(inlineCopyButton);
        expectThemeTextContrast(inlineCopyButton);

        fireEvent.click(screen.getByRole("button", { name: detailsButtonName }));
        const modalCopyButtons = screen
          .getAllByRole("button")
          .filter((btn) => btn.textContent?.trim() === provenanceCopyLabel && btn !== inlineCopyButton);
        expect(modalCopyButtons.length).toBeGreaterThan(0);
        for (const button of modalCopyButtons) {
          expect(button.getAttribute("aria-label")).toBeTruthy();
          expectTargetSize(button, { phoneMin: 44, desktopMin: 36 });
          expectSharedFocusRing(button);
          expectThemeTextContrast(button);
        }
      });

      it("gives WorkflowRunProvenancePanel Copy button a 44px phone / 36px desktop target", async () => {
        const user = userEvent.setup();
        const translatedLabels = createWorkflowRunProvenanceLabels(
          createUiTranslator(undefined, { locale, messages }),
          { keyPrefix: "observability.workflowRun.provenance" }
        );
        renderWithIntl(
          <div dir={dir}>
            <WorkflowRunProvenancePanel
              appBasePath="/portal"
              labels={translatedLabels}
              workflowRun={{
                id: "run-1",
                triggered_by_request_id: "activity-1",
                context: { trigger_source: "manual" },
              }}
            />
          </div>,
          { locale, messages }
        );

        const copyButton = screen.getByRole("button", {
          name: `${provenanceCopyLabel}: ${provenanceFieldLabel}`,
        });
        expectTargetSize(copyButton, { phoneMin: 44, desktopMin: 36 });
        expectSharedFocusRing(copyButton);
        expectThemeTextContrast(copyButton);

        await user.click(copyButton);
        expect(mockedCopy).toHaveBeenCalledWith("activity-1");
      });

      it("gives FilterChips remove/clear-all, TableToolbar search clear, and CopyFieldButton >= 24x24 px targets with logical alignment", async () => {
        const user = userEvent.setup();
        const onRemove = jest.fn();
        const onClearAll = jest.fn();
        const onSearchClear = jest.fn();
        const chips: ChipItem[] = [
          { id: "c1", label: "Status", detail: "Active", type: "filter" },
          { id: "c2", label: "Created", detail: "Desc", type: "sort" },
        ];
        const tTable = (key: string) => {
          if (key === "viewBar.clearAll") return clearAllLabel;
          if (key === "viewBar.removeChipAria") return removeChipAria;
          if (key === "search.clearAria") return searchClearAria;
          return key;
        };

        renderWithIntl(
          <div dir={dir}>
            <FilterChips
              t={tTable}
              chips={chips}
              onRemove={onRemove}
              onClearAll={onClearAll}
            />
            <TableToolbar
              t={tTable}
              searchTerm="ZZTEST000000"
              onSearchChange={() => undefined}
              onSearchClear={onSearchClear}
              searchDebounceMs={200}
              searchDebounceOptions={[200]}
              onSearchDebounceChange={() => undefined}
              clientFilterActive={false}
              filteredCount={1}
              totalCount={1}
              clientPaginationEnabled={false}
              resolvedClientPage={1}
              totalClientPages={1}
              canPageBack={false}
              canPageForward={false}
              showPageControls={false}
              pageInput="1"
              onPageInputChange={() => undefined}
              onPageInputBlur={() => undefined}
              onFirstPage={() => undefined}
              onPrevPage={() => undefined}
              onNextPage={() => undefined}
              onLastPage={() => undefined}
              testIdPrefix="tracking-results"
            />
            <CopyFieldButton
              value="ZZTEST000000"
              label={locale === "ar" ? "رقم التتبع" : "Tracking number"}
            />
          </div>,
          { locale, messages }
        );

        const clearAllButton = screen.getByRole("button", { name: clearAllLabel });
        expectTargetSize(clearAllButton, { phoneMin: 44, desktopMin: 36 });
        expectSharedFocusRing(clearAllButton);
        expectThemeTextContrast(clearAllButton);

        const removeButtons = screen.getAllByRole("button", { name: removeChipAria });
        expect(removeButtons).toHaveLength(2);
        for (const removeButton of removeButtons) {
          expectTargetSize(removeButton, { phoneMin: 24, desktopMin: 24 });
          expectSharedFocusRing(removeButton);
          expect(removeButton.className).toContain("ms-0.5");
        }

        const searchClearButton = screen.getByTestId("tracking-results-table-search-clear");
        expectTargetSize(searchClearButton, { phoneMin: 24, desktopMin: 24 });
        expectSharedFocusRing(searchClearButton);
        expect(searchClearButton.className).toContain("end-1");
        expect(searchClearButton.className).not.toMatch(/\b(?:left|right)-/);

        const copyFieldButton = screen.getByRole("button", { name: copyFieldAria });
        expectTargetSize(copyFieldButton, { phoneMin: 24, desktopMin: 24 });
        expectSharedFocusRing(copyFieldButton);

        await user.click(clearAllButton);
        expect(onClearAll).toHaveBeenCalledTimes(1);

        await user.click(searchClearButton);
        expect(onSearchClear).toHaveBeenCalledTimes(1);
      });
    }
  );
});
