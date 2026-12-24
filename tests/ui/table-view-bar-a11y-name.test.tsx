import { screen } from "@testing-library/react";
import { unwrapMessagesImport } from "@masarx/config";
import * as enRaw from "../../packages/config/messages/en.json";
import * as arRaw from "../../packages/config/messages/ar.json";
import { createUiTranslator } from "../../packages/ui/src/i18n";
import { TableToolbar } from "../../packages/ui/src/table/toolbar";
import { TableViewBar, type TablePanelKey } from "../../packages/ui/src/table/view-bar";
import { renderWithIntl } from "./test-utils";

// WCAG 2.5.3 (axe `label-content-name-mismatch`, #2500): a control's accessible
// name must contain the words it shows. Axe only checks controls that set
// aria-label or aria-labelledby, then needs the visible words, in order, inside
// that name.

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));

type Tree = { [key: string]: string | Tree };
type MessagesImport = Tree | { default: Tree };
const en = unwrapMessagesImport(enRaw as MessagesImport) as Tree;
const ar = unwrapMessagesImport(arRaw as MessagesImport) as Tree;

const words = (text: string) => text.toLowerCase().split(/\s+/).filter(Boolean);

function containsWordsInOrder(name: string, visible: string) {
  const haystack = words(name);
  const needle = words(visible);
  if (needle.length === 0) return true;
  for (let i = 0; i + needle.length <= haystack.length; i += 1) {
    if (needle.every((word, j) => haystack[i + j] === word)) return true;
  }
  return false;
}

// Text a sighted user sees below `sm`, where `sr-only` text is clipped.
function phoneVisibleText(element: HTMLElement) {
  const clone = element.cloneNode(true) as HTMLElement;
  clone
    .querySelectorAll('[class~="sr-only"], [aria-hidden="true"]')
    .forEach((node) => node.remove());
  return clone.textContent ?? "";
}

// Text a sighted user sees from `sm` up, where `sm:not-sr-only` shows the label.
function desktopVisibleText(element: HTMLElement) {
  const clone = element.cloneNode(true) as HTMLElement;
  clone
    .querySelectorAll('[aria-hidden="true"]')
    .forEach((node) => node.remove());
  clone.querySelectorAll('[class~="sr-only"]').forEach((node) => {
    if (!node.classList.contains("sm:not-sr-only")) node.remove();
  });
  return clone.textContent ?? "";
}

describe.each([
  { locale: "en", catalog: en },
  { locale: "ar", catalog: ar },
] as const)("table view bar control names in $locale", ({ locale, catalog }) => {
  const t = createUiTranslator("ui.resourceTable", { locale, messages: catalog });
  const label = (key: string) => t(`viewBar.${key}`) as string;

  function renderViewBar(counts: {
    filters: number;
    sort: number;
    group: number;
    visibleColumns: number;
    views: number;
  }) {
    const views = Array.from({ length: counts.views }, (_, index) => ({
      id: `v${index + 1}`,
      label: `View ${index + 1}`,
    }));
    renderWithIntl(
      <TableViewBar
        t={t as never}
        views={views}
        activeViewId="v1"
        onViewChange={jest.fn()}
        viewTabsMax={5}
        viewDirty={false}
        hasBaseHref
        canManageViews
        activePanel="sort"
        onPanelToggle={jest.fn()}
        testIdPrefix="a11y"
        onResetView={jest.fn()}
        sortingLabel=""
        groupingLabel=""
        filtersLabel=""
        filtersCount={counts.filters}
        sortCount={counts.sort}
        groupCount={counts.group}
        visibleColumnsCount={counts.visibleColumns}
        totalColumnsCount={5}
      />,
      { locale, messages: catalog }
    );
  }

  function expectControl(key: TablePanelKey, expectedName: string) {
    const control = screen.getByTestId(`a11y-view-control-${key}`);
    expect(control).not.toHaveAttribute("aria-label");
    expect(control).not.toHaveAttribute("aria-labelledby");
    expect(control).toHaveAccessibleName(expectedName);
    const desktop = desktopVisibleText(control).replace(/\s+/g, " ").trim();
    expect(desktop).toBe(expectedName);
    expect(containsWordsInOrder(expectedName, phoneVisibleText(control))).toBe(true);
  }

  test("controls with counts are named by their visible label, then the count", () => {
    renderViewBar({ filters: 2, sort: 1, group: 12, visibleColumns: 3, views: 2 });
    expectControl("filters", `${label("filters")} 2`);
    expectControl("sort", `${label("sort")} 1`);
    expectControl("group", `${label("group")} 12`);
    expectControl("properties", `${label("properties")} 3/5`);
    expectControl("views", `${label("views")} 2`);
  });

  test("controls without counts are named by their visible label only", () => {
    renderViewBar({ filters: 0, sort: 0, group: 0, visibleColumns: 5, views: 1 });
    for (const key of ["filters", "sort", "group", "properties", "views", "formatting", "export"] as const) {
      expectControl(key, label(key));
    }
  });

  test("pager buttons keep their visible words inside the accessible name", () => {
    renderWithIntl(
      <TableToolbar
        t={t as never}
        searchTerm=""
        onSearchChange={jest.fn()}
        onSearchClear={jest.fn()}
        clientFilterActive={false}
        filteredCount={60}
        totalCount={60}
        clientPaginationEnabled
        resolvedClientPage={2}
        totalClientPages={3}
        canPageBack
        canPageForward
        showPageControls
        pageInput="2"
        onPageInputChange={jest.fn()}
        onPageInputBlur={jest.fn()}
        onFirstPage={jest.fn()}
        onPrevPage={jest.fn()}
        onNextPage={jest.fn()}
        onLastPage={jest.fn()}
        testIdPrefix="a11y"
      />,
      { locale, messages: catalog }
    );
    for (const key of ["first", "prev", "next", "last"] as const) {
      const button = screen.getByTestId(`a11y-table-page-${key}`);
      const name = button.getAttribute("aria-label") ?? "";
      const visible = desktopVisibleText(button);
      expect(visible.trim()).toBe(t(`paging.${key}`));
      expect({ key, name, visible, ok: containsWordsInOrder(name, visible) }).toEqual({
        key,
        name,
        visible,
        ok: true,
      });
    }
  });
});
