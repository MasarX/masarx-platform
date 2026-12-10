// #2213: axe scrollable-region-focusable also flags boxes that scroll only sideways, and the access policy request
// page's current-policy JSON must be a named, focusable region (QA hardening on #2216), in English and Arabic.
import * as fs from "fs";
import * as path from "path";
import type React from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createUiServerClient } from "@masarx/api/server";
import { AccessPolicyRequestPage } from "../../packages/ui/src/access-policy-request-page";
import { BlockCatalogSidebar } from "../../packages/ui/src/label-designer/block-catalog-sidebar";
import { CanvasLayersPanel } from "../../packages/ui/src/label-designer/canvas/canvas-layers-panel";
import { KanbanBoard } from "../../packages/ui/src/kanban/kanban-board";
import { focusRingClasses } from "../../packages/ui/src/form-classes";
import { createUiTranslator } from "../../packages/ui/src/i18n";
import { WorkflowRunLogsPanel } from "../../packages/ui/src/workflow-run-logs-panel";
import { createWorkflowRunLogsPanelLabels } from "../../packages/ui/src/workflow-run-logs-labels";
import { renderWithIntl } from "./test-utils";

let mockLocale = "en";
jest.mock("server-only", () => ({}));
jest.mock("@masarx/config", () => ({
  ...jest.requireActual("@masarx/config"),
  getPublicConfig: () => ({ locale: mockLocale }),
}));
jest.mock("next/navigation", () => ({
  usePathname: () => "/access-policy/request",
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ children, href, ...props }: React.PropsWithChildren<{ href: string }>) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));
jest.mock("../../packages/ui/src/access-policy-request-form", () => ({
  AccessPolicyRequestForm: () => <div data-testid="access-policy-request-mock-form" />,
}));
jest.mock("@masarx/api/server", () => ({
  createUiServerClient: jest.fn(),
}));

const scopeId = "550e8400-e29b-41d4-a716-446655440000";
const policy = {
  policy: {
    capabilities: Array.from({ length: 40 }, (_, index) => ({ key: `capability_${index}.read`, label: `Capability ${index}` })),
    roles: [{ key: "ops_admin", label: "Ops admin", capability_keys: ["*"] }],
    assignments: {},
  },
  settings_resolution_id: "660e8400-e29b-41d4-a716-446655440222",
  scope_type: "tenant",
  scope_id: scopeId,
  scope_label: "Sample Organization",
};

describe.each(["en", "ar"])("access policy request current policy region (%s)", (locale) => {
  beforeEach(() => {
    mockLocale = locale;
    jest.mocked(createUiServerClient).mockReturnValue({
      me: jest.fn().mockResolvedValue({
        access_scope: { scope_type: "tenant", scope_id: scopeId, scope_label: "Sample Organization" },
      }),
      accessPolicy: jest.fn().mockResolvedValue(policy),
      requestAccessPolicyChange: jest.fn(),
    } as never);
  });

  test("the current policy JSON scrolls as a named, focusable region", async () => {
    const t = createUiTranslator("ui.accessPolicyRequestPage", { locale });
    const page = await AccessPolicyRequestPage({
      appLabel: "Console",
      testIdPrefix: "console-access-policy-request",
      returnHref: "/access-policy",
    });
    render(page as React.ReactElement);

    const section = screen.getByTestId("console-access-policy-request-section-current");
    const region = within(section).getByRole("region", { name: t("summary.currentPolicy") });
    expect(region.tagName).toBe("PRE");
    expect(region.getAttribute("tabindex")).toBe("0");
    expect(region.className).toContain("max-h-80");
    expect(region.className).toContain("overflow-auto");
    const classes = Array.from(region.classList);
    for (const token of focusRingClasses.split(" ")) expect(classes).toContain(token);
    expect(region.textContent).toContain("capability_39.read");
    region.focus();
    expect(region).toHaveFocus();
  });
});

test("pickup record region names come from both catalogs", () => {
  for (const key of ["regions.failureAction", "regions.pickupRequest", "regions.pickupAssignment"]) {
    const en = createUiTranslator("ui.pickupOperations", { locale: "en" })(key);
    const ar = createUiTranslator("ui.pickupOperations", { locale: "ar" })(key);
    expect(en).not.toBe(key);
    expect(ar).not.toBe(key);
    expect(ar).not.toBe(en);
    expect(ar).toMatch(/[؀-ۿ]/);
  }
});

// A scroll box repeated once per row is a named group whose name adds the row's visible label, so two rows never
// share a name and no two region landmarks share one (axe landmark-unique).
describe.each(["en", "ar"])("repeated row scroll boxes (%s)", (locale) => {
  beforeEach(() => {
    mockLocale = locale;
  });

  test("two workflow run steps with the same operation get distinct group names and no duplicate regions", async () => {
    const user = userEvent.setup();
    const t = createUiTranslator("ui.workflowStudio", { locale });
    const labels = createWorkflowRunLogsPanelLabels(t as Parameters<typeof createWorkflowRunLogsPanelLabels>[0], {
      keyPrefix: "steps.flow.runInspector.logs",
    });
    const steps = [1, 2].map((sequence) => ({
      id: `step-${sequence}`,
      sequence_order: sequence,
      operation_name: "notify_client",
      step_status: "completed",
      operation_result: { delivered: true, attempt: sequence },
      metadata: { channel: "sms", sequence },
    }));
    renderWithIntl(<WorkflowRunLogsPanel steps={steps} appBasePath="/console" labels={labels} testIdPrefix="run" />, {
      locale,
    });
    await user.click(screen.getByRole("tab", { name: labels.tabs.advanced }));

    const groupNames = (title: string) =>
      screen
        .getAllByRole("group", { hidden: true })
        .filter((element) => element.tagName === "PRE")
        .map((element) => element.getAttribute("aria-label") ?? "")
        .filter((name) => name.startsWith(title));
    for (const title of [labels.step.resultLabel, labels.step.metadataLabel]) {
      const names = groupNames(title);
      expect(names).toHaveLength(2);
      expect(new Set(names).size).toBe(2);
      for (const name of names) expect(name).not.toBe(title);
    }
    for (const element of screen.getAllByRole("group", { hidden: true }).filter((node) => node.tagName === "PRE")) {
      expect(element.getAttribute("tabindex")).toBe("0");
    }

    const regionNames = screen.queryAllByRole("region", { hidden: true }).map((element) => element.getAttribute("aria-label"));
    expect(regionNames.length).toBe(new Set(regionNames).size);
  });
});

// In a read-only label designer every field, asset and layer button is disabled, so each list is itself a named,
// focusable region. jsdom has no layout, so the rows stand in for lists longer than their max-h caps.
describe.each(["en", "ar"])("read-only label designer lists (%s)", (locale) => {
  beforeEach(() => {
    mockLocale = locale;
  });

  const expectFocusableRegion = (region: HTMLElement) => {
    expect(region.getAttribute("tabindex")).toBe("0");
    const classes = Array.from(region.classList);
    for (const token of focusRingClasses.split(" ")) expect(classes).toContain(token);
    const buttons = within(region).getAllByRole("button");
    expect(buttons.length).toBeGreaterThan(8);
    for (const button of buttons) expect(button).toBeDisabled();
    region.focus();
    expect(region).toHaveFocus();
  };

  test("the block catalog's field and asset lists", () => {
    const t = createUiTranslator("ui.labelDesigner.canvas", { locale });
    for (const key of ["fieldListLabel", "assetListLabel", "layerListLabel"]) expect(t(key)).not.toContain(key);
    const fieldCatalog = Array.from({ length: 20 }, (_, index) => ({ path: `shipment.field_${index}`, label: `Field ${index}` }));
    const assets = Array.from({ length: 12 }, (_, index) => ({ name: `asset-${index}`, path: `assets/asset-${index}.png` }));
    render(<BlockCatalogSidebar fieldCatalog={fieldCatalog} assets={assets} readOnly onAddBlock={jest.fn()} />);
    expectFocusableRegion(screen.getByRole("region", { name: t("fieldListLabel") }));
    expectFocusableRegion(screen.getByRole("region", { name: t("assetListLabel") }));
  });

  test("the layers panel", () => {
    const t = createUiTranslator("ui.labelDesigner.canvas", { locale });
    const blocks = Array.from({ length: 12 }, (_, index) => ({ type: "text" as const, x: 0, y: index * 20, name: `Layer ${index}` }));
    render(<CanvasLayersPanel blocks={blocks} selectedIndices={[]} readOnly onSelect={jest.fn()} onBlocksChange={jest.fn()} />);
    expectFocusableRegion(screen.getByRole("region", { name: t("layerListLabel") }));
  });
});

// A kanban card is a button, so a board with cards is reached through them; a board with no card is a named, focusable
// region itself, since its empty columns can still overflow sideways.
describe.each(["en", "ar"])("kanban board scroll box (%s)", (locale) => {
  beforeEach(() => {
    mockLocale = locale;
  });

  const emptyColumns = ["pending", "transit", "delivered"].map((id) => ({ id, title: id, cards: [] }));

  test("an empty board takes focus as a named region", () => {
    const t = createUiTranslator("ui.kanbanBoard", { locale });
    render(<KanbanBoard columns={emptyColumns} />);
    const board = screen.getByRole("region", { name: t("boardLabel") });
    expect(board.getAttribute("tabindex")).toBe("0");
    expect(within(board).queryAllByRole("button")).toEqual([]);
    board.focus();
    expect(board).toHaveFocus();
  });

  test("a board with a card adds no extra tab stop before the card", async () => {
    const user = userEvent.setup();
    const t = createUiTranslator("ui.kanbanBoard", { locale });
    const columns = emptyColumns.map((column, index) => (index === 0 ? { ...column, cards: [{ id: "1", title: "Card A" }] } : column));
    render(<KanbanBoard columns={columns} />);
    expect(screen.getByRole("region", { name: t("boardLabel") }).hasAttribute("tabindex")).toBe(false);
    await user.tab();
    expect(screen.getByRole("button", { name: "Card A" })).toHaveFocus();
  });
});

// Every scroll box in the shared UI (overflow auto or scroll, in a literal or computed className or a style object, on
// any element) must be reachable by keyboard: it uses the scrollRegionProps helper, sets tabIndex 0 itself, or is
// listed below because it can never overflow or always holds an enabled control, in every state (read-only, empty,
// filtered, loading). A new scroll box must take one of those three paths.
const ALWAYS_HOLDS_CONTROLS: { file: string; fragment: string; reason: string }[] = [
  { file: "app-shell.tsx", fragment: "lg:h-full lg:overflow-y-auto", reason: "desktop sidebar: holds the navigation links and buttons" },
  { file: "app-shell.tsx", fragment: "lg:overflow-y-auto lg:pb-10", reason: "page scroll area: holds each page's header actions and links" },
  { file: "combobox.tsx", fragment: "max-h-[300px] w-full overflow-auto", reason: "listbox popup: opens only from its focused input" },
  { file: "drawer.tsx", fragment: "max-w-md overflow-y-auto", reason: "dialog: focus is trapped inside with its controls" },
  { file: "modal.tsx", fragment: "max-w-lg -translate-x-1/2 -translate-y-1/2 overflow-y-auto", reason: "dialog: focus is trapped inside with its controls" },
  { file: "label-designer/keyboard-shortcuts-modal.tsx", fragment: "max-w-md overflow-y-auto", reason: "dialog with its close button" },
  { file: "resource-detail-modal.tsx", fragment: "max-h-[85vh] overflow-auto", reason: "dialog: focus is trapped inside with its controls" },
  { file: "resource-import-launcher.tsx", fragment: "max-w-[min(100vw,1120px)] overflow-y-auto", reason: "dialog: focus is trapped inside with its controls" },
  { file: "label-designer/asset-picker-modal.tsx", fragment: "grid grid-cols-4 gap-2 overflow-y-auto", reason: "asset tiles are buttons" },
  { file: "mapping-studio/payload-path-picker.tsx", fragment: "max-h-64 space-y-2 overflow-auto", reason: "each path row has a Use button" },
  { file: "notification-center.tsx", fragment: "max-h-80 overflow-y-auto", reason: "notifications are buttons; the empty state does not scroll" },
  { file: "resource-detail-client.tsx", fragment: "overflow-auto rounded-md border border-ui-border/20 p-4", reason: "detail body starts with its back-to-list button" },
  { file: "resource-detail-panel.tsx", fragment: "h-full overflow-y-auto", reason: "detail aside starts with its back-to-list button" },
  { file: "table/analytics-panel.tsx", fragment: "mt-3 overflow-x-auto rounded-lg", reason: "its element sets tabIndex 0 and aria-label itself" },
  { file: "table/viewport.tsx", fragment: "max-h-[calc(100vh-14rem)] overflow-auto", reason: "column headers are sort buttons" },
  { file: "workflow-canvas/palette/operation-palette.tsx", fragment: "max-h-72 space-y-1 overflow-y-auto", reason: "operation matches are buttons; error and loading states do not scroll" },
  { file: "workflow-canvas/panels/step-editor-panel.tsx", fragment: "flex-1 space-y-4 overflow-y-auto", reason: "step editor form fields" },
  { file: "workflow-template-steps-builder.tsx", fragment: "max-h-72 space-y-1 overflow-y-auto", reason: "palette matches are buttons; error and loading states do not scroll" },
];

test("every shared UI scroll box is keyboard reachable or listed with a reason", () => {
  const root = path.join(__dirname, "../../packages/ui/src");
  const token = /\boverflow(?:-[xy])?-(?:auto|scroll)\b|\boverflow[XY]?\s*:\s*["'](?:auto|scroll)["']/g;
  const offenders: string[] = [];
  const usedAllowances = new Set<number>();
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name) && !/\.stories\.tsx$|\.test\.tsx?$/.test(entry.name)) {
        const source = fs.readFileSync(full, "utf8");
        const file = path.relative(root, full).split(path.sep).join("/");
        for (const match of source.matchAll(token)) {
          const at = match.index ?? 0;
          const lineStart = source.lastIndexOf("\n", at) + 1;
          const lineEnd = source.indexOf("\n", at);
          const line = source.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
          const tagStart = source.slice(0, at).search(/<[A-Za-z][\w.]*\b[^<]*$/);
          const tagEnd = source.slice(at).search(/>\s*(\r?\n|<|\{)/);
          const tag = tagStart >= 0 && tagEnd >= 0 ? source.slice(tagStart, at + tagEnd + 1) : "";
          if (line.includes("scrollRegionProps(") || /tabIndex=\{0\}/.test(tag)) continue;
          const allowance = ALWAYS_HOLDS_CONTROLS.findIndex((entry) => entry.file === file && line.includes(entry.fragment));
          if (allowance >= 0) {
            usedAllowances.add(allowance);
            continue;
          }
          offenders.push(`${file}:${source.slice(0, at).split("\n").length}: ${line.trim()}`);
        }
      }
    }
  };
  walk(root);
  expect(offenders).toEqual([]);
  // Each listed box still exists, so the list cannot go stale.
  expect(ALWAYS_HOLDS_CONTROLS.filter((_, index) => !usedAllowances.has(index))).toEqual([]);
});
