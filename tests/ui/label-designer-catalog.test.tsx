/**
 * @jest-environment jsdom
 */
import * as React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { unwrapMessagesImport } from "@masarx/config";
import * as enRaw from "../../packages/config/messages/en.json";
import * as arRaw from "../../packages/config/messages/ar.json";
import { AssetPickerModal } from "../../packages/ui/src/label-designer/asset-picker-modal";
import { BlockCatalogSidebar } from "../../packages/ui/src/label-designer/block-catalog-sidebar";
import { BlockPropertyPanel } from "../../packages/ui/src/label-designer/block-property-panel";
import { CanvasBarcodeBlock } from "../../packages/ui/src/label-designer/canvas/canvas-barcode-block";
import { CanvasBlock } from "../../packages/ui/src/label-designer/canvas/canvas-block";
import type { TemplateBlock } from "../../packages/ui/src/label-designer/canvas/canvas-types";
import { DraftWorkflow } from "../../packages/ui/src/label-designer/draft-workflow";
import { FontSelector } from "../../packages/ui/src/label-designer/font-selector";
import { KeyboardShortcutsModal } from "../../packages/ui/src/label-designer/keyboard-shortcuts-modal";
import { PdfPreview } from "../../packages/ui/src/label-designer/pdf-preview-document";
import {
  parseScopeOptions,
  parseShipmentBoxOptions,
  readFileAsBase64,
  shortId,
} from "../../packages/ui/src/label-designer/utils";

type Tree = { [key: string]: string | Tree };
type Catalog = { ui: { labelDesigner: Tree } };
type MessagesImport = Record<string, unknown> | { default: Record<string, unknown> };
const en = unwrapMessagesImport(enRaw as MessagesImport) as Catalog;
const ar = unwrapMessagesImport(arRaw as MessagesImport) as Catalog;

// Barcode encoders fail, so a barcode block stays in its loading state until the promise settles.
jest.mock("bwip-js/browser", () => {
  const fail = () => { throw new Error("synthetic encoder failure"); };
  return { code128: fail, code39: fail, datamatrix: fail, ean13: fail, pdf417: fail, qrcode: fail, upca: fail, drawingSVG: () => ({}) };
});
// The visual canvas fails to render, so the draft workflow shows its error fallback.
jest.mock("../../packages/ui/src/label-designer/canvas/label-canvas", () => ({
  LabelCanvas: () => { throw new Error("synthetic canvas failure"); },
}));
type DocumentProps = { onLoadError: (error: Error) => void };
const mockDocuments: DocumentProps[] = [];
jest.mock("react-pdf", () => ({
  pdfjs: { version: "fixture", GlobalWorkerOptions: { workerSrc: "" } },
  Document: (props: DocumentProps) => { mockDocuments.push(props); return <div />; },
  Page: () => <div />,
}));
jest.mock("../../packages/ui/src/label-designer/pdf-worker-url.mjs", () => ({ __esModule: true, default: "/fixture-worker.mjs" }));

const locales = [
  { name: "English", locale: "en", catalog: en },
  { name: "Arabic", locale: "ar", catalog: ar },
] as const;

const lookup = (tree: Tree, path: string) => {
  const value = path.split(".").reduce<string | Tree | undefined>((node, part) => (node as Tree | undefined)?.[part], tree);
  if (typeof value !== "string") throw new Error(`missing catalog key ui.labelDesigner.${path}`);
  return value;
};
const fill = (template: string, values: Record<string, string>) =>
  Object.entries(values).reduce((text, [key, value]) => text.replace(`{${key}}`, value), template);

const block = (overrides: Partial<TemplateBlock>): TemplateBlock => ({ type: "text", x: 0, y: 0, width: 100, height: 20, ...overrides });
const canvasProps = { index: 0, scale: 1, isSelected: false, isHovered: false, onSelect: jest.fn(), onHover: jest.fn() };
const draft = { id: "draft-1", scope_type: "tenant" as const, scope_id: "org-1", label_type: "shipping", draft_name: "Synthetic draft", draft_value: { blocks: [] }, status: "draft", updated_at: "2026-01-01", published_at: null };
const draftProps = {
  prefix: "ld", canWrite: true, isBusy: false, busyAction: null, selectedScope: { scopeType: "tenant", scopeId: "org-1" },
  drafts: [draft], selectedDraftId: "draft-1", draftName: "Synthetic draft", labelType: "shipping", labelTypeOptions: ["shipping"],
  draftEditor: '{"blocks": []}', draftEditorError: null, onDraftSelection: jest.fn(), onDraftNameChange: jest.fn(),
  onLabelTypeChange: jest.fn(), onDraftEditorChange: jest.fn(), onCreateDraft: jest.fn(), onSaveDraft: jest.fn(),
  onValidateDraft: jest.fn(), onPublishDraft: jest.fn(),
};

describe.each(locales)("label designer copy in $name", ({ locale, catalog }) => {
  const t = (path: string) => lookup(catalog.ui.labelDesigner, path);
  const english = (path: string) => lookup(en.ui.labelDesigner, path);
  // In Arabic, no element may still show the English text of a ported key.
  const expectNotEnglish = (...paths: string[]) => {
    if (locale !== "ar") return;
    for (const path of paths) expect(screen.queryByText(english(path))).toBeNull();
  };
  const originalLocale = process.env.NEXT_PUBLIC_LOCALE;

  beforeEach(() => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    mockDocuments.length = 0;
  });
  afterEach(() => {
    if (originalLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
    else process.env.NEXT_PUBLIC_LOCALE = originalLocale;
  });

  test("asset picker close button", () => {
    render(<AssetPickerModal open assets={[]} onSelect={jest.fn()} onClose={jest.fn()} />);
    expect(screen.getByRole("button", { name: t("assets.close") })).toBeInTheDocument();
    expectNotEnglish("assets.close");
  });

  test("block catalog buttons and asset count", () => {
    render(<BlockCatalogSidebar fieldCatalog={[]} assets={[{ name: "logo.png", path: "org/logo.png" }]} onAddBlock={jest.fn()} />);
    const keys = ["text", "barcode", "qrCode", "ean13", "image", "line", "rectangle"].map((key) => `canvas.blockCatalog.${key}`);
    for (const key of keys) expect(screen.getByRole("button", { name: t(key) })).toBeInTheDocument();
    expect(screen.getByText(fill(t("canvas.blockCatalog.assets"), { count: "1" }))).toBeInTheDocument();
    expectNotEnglish(...keys.filter((key) => !key.endsWith("ean13")));
  });

  test("text block properties: placeholder, alignment options, font and color", () => {
    render(<BlockPropertyPanel block={block({ type: "text" })} blockIndex={0} onUpdate={jest.fn()} />);
    expect(screen.getByPlaceholderText(t("blockProps.valuePathPlaceholder"))).toBeInTheDocument();
    const options = ["alignLeft", "alignCenter", "alignRight", "valignTop", "valignMiddle", "valignBottom"].map((key) => `blockProps.${key}`);
    for (const key of options) expect(screen.getByRole("option", { name: t(key) })).toBeInTheDocument();
    expect(screen.getByText(`Inter ${t("blockProps.fontRegular")}`)).toBeInTheDocument();
    expect(screen.getByLabelText(t("blockProps.pickColor"))).toBeInTheDocument();
    expectNotEnglish(...options, "blockProps.pickColor");
    if (locale === "ar") expect(screen.queryByText("Inter Regular")).toBeNull();
  });

  test("barcode and image block placeholders", () => {
    const { unmount } = render(<BlockPropertyPanel block={block({ type: "barcode", barcode_type: "code128" })} blockIndex={0} onUpdate={jest.fn()} />);
    expect(screen.getByPlaceholderText(t("blockProps.valuePathPlaceholder"))).toBeInTheDocument();
    unmount();
    render(<BlockPropertyPanel block={block({ type: "image" })} blockIndex={0} onUpdate={jest.fn()} />);
    expect(screen.getByPlaceholderText(t("blockProps.assetRefPlaceholder"))).toBeInTheDocument();
  });

  test("font selector joins the family name with the catalog style word", () => {
    render(<FontSelector value="mono-bold" onChange={jest.fn()} />);
    expect(screen.getByText(`IBM Plex Mono ${t("blockProps.fontBold")}`)).toBeInTheDocument();
    if (locale === "ar") expect(screen.queryByText("IBM Plex Mono Bold")).toBeNull();
  });

  test("canvas placeholders and loading text", () => {
    render(
      <svg>
        <CanvasBlock {...canvasProps} block={block({ type: "text" })} />
        <CanvasBlock {...canvasProps} index={1} block={block({ type: "image" })} />
        <CanvasBlock {...canvasProps} index={2} block={block({ type: "barcode", barcode_type: "code128" })} />
      </svg>,
    );
    expect(screen.getByText(t("blockProps.placeholderText"))).toBeInTheDocument();
    expect(screen.getByText(t("blockProps.placeholderImage"))).toBeInTheDocument();
    expect(screen.getByText(t("blockProps.loading"))).toBeInTheDocument();
    expectNotEnglish("blockProps.placeholderText", "blockProps.placeholderImage", "blockProps.loading");
  });

  test("barcode block loading and invalid states", () => {
    const { container, unmount } = render(<svg><CanvasBarcodeBlock block={block({ type: "barcode", barcode_type: "code128", fallback: `L-${locale}` })} x={0} y={0} width={100} height={40} scale={1} /></svg>);
    expect(container.querySelector("text")?.textContent).toBe(t("blockProps.loading"));
    unmount();
    const invalid = render(<svg><CanvasBarcodeBlock block={block({ type: "barcode", barcode_type: "synthetic-unknown" })} x={0} y={0} width={100} height={40} scale={1} /></svg>);
    expect(invalid.container.querySelector("text")?.textContent).toBe(t("blockProps.barcodeDataInvalid"));
  });

  test("keyboard shortcuts list, gesture name and close label", () => {
    render(<KeyboardShortcutsModal open onClose={jest.fn()} />);
    const descriptions = ["deleteSelected", "deselect", "nudgeSmall", "nudgeLarge", "multiSelect", "inlineEdit", "panCanvas", "zoom"]
      .map((key) => `canvas.shortcuts.${key}`);
    for (const key of [...descriptions, "canvas.undo", "canvas.redo", "canvas.copy", "canvas.paste", "canvas.duplicate",
      "canvas.bringForward", "canvas.sendBackward", "canvas.bringToFront", "canvas.sendToBack", "canvas.shortcuts.doubleClickText"]) {
      expect(screen.getByText(t(key))).toBeInTheDocument();
    }
    // The last row reuses the dialog title key, so the text shows twice.
    expect(screen.getAllByText(t("canvas.keyboardShortcuts"))).toHaveLength(2);
    expect(screen.getByLabelText(t("canvas.shortcuts.close"))).toBeInTheDocument();
    expectNotEnglish(...descriptions, "canvas.shortcuts.doubleClickText");
    if (locale === "ar") expect(screen.queryByLabelText("Close")).toBeNull();
  });

  test("draft workflow visual editor failure", async () => {
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      render(<DraftWorkflow {...draftProps} />);
      expect(await screen.findByText(t("draft.visualEditorFailed"))).toBeInTheDocument();
      expectNotEnglish("draft.visualEditorFailed");
    } finally {
      consoleError.mockRestore();
    }
  });

  test("PDF load failure without a library message", () => {
    const { container } = render(<PdfPreview pdfBase64="ZmFpbA==" testIdPrefix="pdf" />);
    act(() => mockDocuments[mockDocuments.length - 1]!.onLoadError(new Error("")));
    expect(container).toHaveTextContent(fill(t("preview.pdfError"), { error: t("preview.pdfLoadFailed") }));
  });

  test("box and scope option labels", () => {
    const [box] = parseShipmentBoxOptions([{ id: "box-1", box_number: 2, barcode: "BC-0002" }]);
    expect(box!.label).toBe(`${fill(t("preview.boxOption"), { number: "2" })} • BC-0002`);
    const organizationId = "00000000-aaaa-4bbb-8ccc-000000000001";
    const labels = parseScopeOptions({
      organizationId,
      clients: [{ id: "client-1", name: "Synthetic Client" }],
      senders: [{ id: "sender-1", name: "Synthetic Sender" }],
    }).map((option) => option.label);
    expect(labels).toEqual([
      fill(t("scope.tenantOption"), { id: shortId(organizationId) }),
      fill(t("scope.clientOption"), { name: "Synthetic Client" }),
      fill(t("scope.senderOption"), { name: "Synthetic Sender" }),
    ]);
  });

  test("file read failure without a reader error", async () => {
    const OriginalFileReader = globalThis.FileReader;
    class FailingReader {
      error = null;
      result = null;
      onerror: (() => void) | null = null;
      onload: (() => void) | null = null;
      readAsDataURL() { queueMicrotask(() => this.onerror?.()); }
    }
    globalThis.FileReader = FailingReader as unknown as typeof FileReader;
    try {
      await expect(readFileAsBase64(new File(["x"], "synthetic.png"))).rejects.toThrow(t("assets.readFileFailed"));
    } finally {
      globalThis.FileReader = OriginalFileReader;
    }
  });
});

test("Arabic copy differs from English for every ported key that is not a code", () => {
  const ported = [
    "assets.close", "assets.readFileFailed", "blockProps.alignLeft", "blockProps.pickColor", "blockProps.loading",
    "canvas.blockCatalog.rectangle", "canvas.shortcuts.zoom", "draft.visualEditorFailed", "preview.pdfLoadFailed",
    "preview.boxOption", "scope.tenantOption", "scope.clientOption", "scope.senderOption",
  ];
  for (const key of ported) expect(lookup(ar.ui.labelDesigner, key)).not.toBe(lookup(en.ui.labelDesigner, key));
});
