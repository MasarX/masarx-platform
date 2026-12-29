/**
 * @jest-environment jsdom
 */
import * as React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { unwrapMessagesImport } from "@masarx/config";
import * as arRaw from "../../packages/config/messages/ar.json";
import { BlockCatalogSidebar } from "../../packages/ui/src/label-designer/block-catalog-sidebar";
import { CanvasLayersPanel } from "../../packages/ui/src/label-designer/canvas/canvas-layers-panel";
import { LabelCanvas } from "../../packages/ui/src/label-designer/canvas/label-canvas";
import { DraftWorkflow } from "../../packages/ui/src/label-designer/draft-workflow";

jest.mock("../../packages/ui/src/label-designer/canvas/canvas-barcode-block", () => ({
  CanvasBarcodeBlock: () => <g data-testid="mock-barcode" />,
}));

type Tree = { [key: string]: string | Tree };
type Catalog = { ui: { labelDesigner: Tree } };
const ar = unwrapMessagesImport(arRaw as Record<string, unknown>) as Catalog;

const arText = (path: string): string => {
  const value = path
    .split(".")
    .reduce<string | Tree | undefined>((node, part) => (node as Tree | undefined)?.[part], ar.ui.labelDesigner);
  if (typeof value !== "string") throw new Error(`Missing Arabic key ui.labelDesigner.${path}`);
  return value;
};

const sampleFieldCatalog = JSON.stringify({
  fields: [
    { path: "shipment.tracking_number", label: "Tracking Number", label_ar: "رقم التتبع" },
    { path: "shipment.service_type", label: "Service Type", label_ar: "نوع الخدمة" },
    { path: "shipment.service_level_label", label: "Service Level", label_ar: "مستوى الخدمة" },
    { path: "shipment.payment_term_label", label: "Payment Term", label_ar: "طريقة الدفع" },
  ],
});

const sampleDraft = {
  id: "draft-ar-1",
  scope_type: "tenant" as const,
  scope_id: "org-ar-1",
  label_type: "shipping",
  draft_name: "مسودة تجريبية",
  draft_value: {
    blocks: [
      { type: "text", x: 10, y: 10, width: 120, height: 24, name: "Title", value_path: "shipment.tracking_number" },
    ],
  },
  status: "draft",
  updated_at: "2026-01-01T00:00:00Z",
  published_at: null,
};

const draftWorkflowProps = {
  prefix: "ld-ar",
  canWrite: true,
  isBusy: false,
  busyAction: null,
  selectedScope: { scopeType: "tenant", scopeId: "org-ar-1" },
  drafts: [sampleDraft],
  selectedDraftId: sampleDraft.id,
  draftName: sampleDraft.draft_name,
  labelType: "shipping",
  labelTypeOptions: [{ value: "shipping", label: "ملصق شحن" }],
  draftEditor: JSON.stringify(sampleDraft.draft_value),
  draftEditorError: null,
  fieldCatalogJson: sampleFieldCatalog,
  assets: [{ name: "logo.png", path: "org/logo.png" }],
  onDraftSelection: jest.fn(),
  onDraftNameChange: jest.fn(),
  onLabelTypeChange: jest.fn(),
  onDraftEditorChange: jest.fn(),
  onCreateDraft: jest.fn(),
  onSaveDraft: jest.fn(),
  onValidateDraft: jest.fn(),
  onPublishDraft: jest.fn(),
};

const FORBIDDEN_ENGLISH_STRINGS = [
  "Draft Workflow",
  "Create draft",
  "Save draft",
  "Validate",
  "Publish",
  "Draft name",
  "Label type",
  "Visual",
  "Code",
  "Blocks",
  "Undo",
  "Redo",
  "Snap",
  "Hide grid",
  "Fields (",
  "Layers",
  "Rectangle",
];

describe("shared Visual Label Designer Arabic localization and WCAG 2.2 AA", () => {
  it.each(["prop", "provider"] as const)(
    "renders DraftWorkflow and lazy visual children in Arabic via %s with zero English UI chrome",
    async (mode) => {
      const ui =
        mode === "prop" ? (
          <DraftWorkflow {...draftWorkflowProps} locale="ar" />
        ) : (
          <NextIntlClientProvider locale="ar" messages={ar}>
            <DraftWorkflow {...draftWorkflowProps} />
          </NextIntlClientProvider>
        );

      const { container } = render(ui);

      await waitFor(() => {
        expect(screen.getByTestId("ld-ar-canvas-undo")).toHaveTextContent(arText("canvas.undo"));
        expect(screen.getByTestId("ld-ar-canvas-redo")).toHaveTextContent(arText("canvas.redo"));
        expect(screen.getByTestId("ld-ar-catalog-sidebar")).toBeInTheDocument();
        expect(screen.getByTestId("layers-panel")).toBeInTheDocument();
      });

      expect(screen.getByText(arText("draft.title"))).toBeInTheDocument();
      expect(screen.getByTestId("ld-ar-create-draft")).toHaveTextContent(arText("draft.createDraft"));
      expect(screen.getByTestId("ld-ar-save-draft")).toHaveTextContent(arText("draft.saveDraft"));
      expect(screen.getByTestId("ld-ar-validate-draft")).toHaveTextContent(arText("draft.validate"));
      expect(screen.getByTestId("ld-ar-publish-draft")).toHaveTextContent(arText("draft.publish"));
      expect(screen.getByTestId("ld-ar-tab-visual")).toHaveTextContent(arText("draft.tabVisual"));
      expect(screen.getByTestId("ld-ar-tab-code")).toHaveTextContent(arText("draft.tabCode"));
      expect(screen.getByTestId("ld-ar-canvas-snap-toggle")).toHaveTextContent(arText("canvas.snapToGrid"));
      expect(screen.getByText(arText("canvas.hideGrid"))).toBeInTheDocument();
      expect(screen.getByText(arText("canvas.layers"))).toBeInTheDocument();
      expect(screen.getByText(arText("canvas.blockCatalog.rectangle"))).toBeInTheDocument();
      expect(screen.getByText(arText("canvas.fields").replace("{count}", "4"))).toBeInTheDocument();

      const fullText = container.textContent ?? "";
      for (const english of FORBIDDEN_ENGLISH_STRINGS) {
        expect(fullText).not.toContain(english);
      }
    },
  );

  it("gives field and asset insertion buttons >= 24px target height classes and RTL-safe alignment", () => {
    render(
      <BlockCatalogSidebar
        locale="ar"
        fieldCatalog={[
          { path: "shipment.tracking_number", label: "Tracking Number", label_ar: "رقم التتبع" },
          { path: "shipment.service_type", label: "Service Type", label_ar: "نوع الخدمة" },
        ]}
        assets={[{ name: "brand-logo.png", path: "org/brand-logo.png" }]}
        onAddBlock={jest.fn()}
      />,
    );

    const fieldButton = screen.getByText("shipment.tracking_number").closest("button");
    const assetButton = screen.getByText("brand-logo.png").closest("button");
    expect(fieldButton).not.toBeNull();
    expect(assetButton).not.toBeNull();
    expect(fieldButton!.className).toContain("min-h-[28px]");
    expect(fieldButton!.className).toContain("text-start");
    expect(assetButton!.className).toContain("min-h-[28px]");
    expect(assetButton!.className).toContain("text-start");
  });

  it("gives canvas layer toggle controls >= 24px target size classes and accessible labels", () => {
    render(
      <CanvasLayersPanel
        locale="ar"
        blocks={[{ type: "text", x: 10, y: 10, width: 100, height: 20, name: "Title" }]}
        selectedIndices={[0]}
        onSelect={jest.fn()}
        onBlocksChange={jest.fn()}
      />,
    );

    const visibilityBtn = screen.getByTestId("layer-0-visibility");
    const lockBtn = screen.getByTestId("layer-0-lock");
    expect(visibilityBtn.className).toContain("min-h-[24px]");
    expect(visibilityBtn.className).toContain("min-w-[24px]");
    expect(visibilityBtn).toHaveAttribute("aria-label", arText("canvas.visible"));
    expect(lockBtn.className).toContain("min-h-[24px]");
    expect(lockBtn.className).toContain("min-w-[24px]");
    expect(lockBtn).toHaveAttribute("aria-label", arText("canvas.unlocked"));
  });

  it("wraps canvas toolbar controls so Redo never overflows narrow mobile viewports", () => {
    render(
      <LabelCanvas
        locale="ar"
        blocks={[{ type: "text", x: 10, y: 10, width: 100, height: 20, fallback: "Sample" }]}
        testIdPrefix="mobile-canvas"
        canUndo
        canRedo
        onUndo={jest.fn()}
        onRedo={jest.fn()}
      />,
    );

    const toolbar = screen.getByTestId("mobile-canvas-toolbar");
    const controls = screen.getByTestId("mobile-canvas-toolbar-controls");
    expect(toolbar.className).toContain("flex-wrap");
    expect(controls.className).toContain("flex-wrap");
    expect(screen.getByTestId("mobile-canvas-redo")).toHaveTextContent(arText("canvas.redo"));
  });
});
