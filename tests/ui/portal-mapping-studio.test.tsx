jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: jest.fn(),
}));

import { fireEvent, screen, waitFor } from "@testing-library/react";
import { createUiClient } from "@masarx/api";
import { MappingStudio } from "../../apps/portal/app/integrations/mappings/new/_parts/studio";
import { valueAt } from "../../apps/portal/app/integrations/mappings/new/_parts/use-studio";
import { renderPortal } from "./portal-test-utils";

const parse = jest.fn();
const infer = jest.fn();
const preview = jest.fn();
const save = jest.fn();
const WORKFLOW = "4d1fbd36-6b6e-4c35-acc4-5e3ad9043830";
const context = {
  targetResourceKey: "shipments",
  workflowTemplateId: WORKFLOW,
};
const review = (blocking: number) => ({
  review_summary: { blocking_count: blocking },
  diagnostics: blocking
    ? [
        {
          code: "required_field_unmapped",
          level: "error",
          blocking: true,
          fieldPath: "status",
          message: "x",
        },
      ]
    : [],
});
const button = (name: string) => screen.getByRole("button", { name });

async function toMatch() {
  const box = await screen.findByLabelText("Paste a sample of the data");
  await screen.findByRole("option", { name: "Shipments" });
  fireEvent.change(box, {
    target: { value: '{"order":{"id":"A1","total":20}}' },
  });
  fireEvent.click(button("Continue"));
  await screen.findByTestId("portal-mapping-studio-match");
}

describe("Portal mapping studio", () => {
  beforeEach(() => {
    jest.resetAllMocks();
    parse.mockResolvedValue({
      normalized_contract: {
        webhook: { sample_payload: { order: { id: "A1", total: 20 } } },
      },
      mapping_suggestion: {
        field_mappings: { reference: ["$.order.id", "$.id"] },
        transforms: { reference: "trim" },
      },
    });
    (createUiClient as jest.Mock).mockReturnValue({
      readRegistry: jest.fn().mockResolvedValue({
        resources: [
          {
            key: "shipments",
            label: "Shipments",
            relation: "public.shipments",
            columns: [{ key: "reference" }, { key: "status" }],
          },
        ],
      }),
      listResource: jest.fn().mockResolvedValue({
        items: [{ id: WORKFLOW, name: "Address check" }],
      }),
      mappingStudio: { parse, infer, preview, save },
    });
  });

  test("matches, checks and turns on a webhook without losing what the server suggested", async () => {
    preview
      .mockResolvedValueOnce({ review: review(1), save_modes: {} })
      .mockResolvedValueOnce({
        review: review(0),
        save_modes: {
          direct_allowed: true,
          draft_allowed: true,
          recommended: "draft",
        },
      });
    save.mockResolvedValue({ ok: true, save_mode: "direct" });
    await renderPortal(
      <MappingStudio artifact="webhook_inbound" context={context} />,
    );
    await toMatch();
    expect(parse).toHaveBeenCalledWith(
      expect.objectContaining({
        source_type: "webhook_sample",
        plugin_kind: "webhook",
      }),
    );
    expect(screen.getByText("Address check")).toBeInTheDocument();

    fireEvent.click(button("Check the connection"));
    expect(
      await screen.findByText(/This field is required but nothing fills it/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
    fireEvent.click(button("Back to matching"));
    fireEvent.change(screen.getByLabelText("Where order.total goes"), {
      target: { value: "status" },
    });
    fireEvent.click(button("Check the connection"));
    await screen.findByText("Everything is ready");
    fireEvent.click(button("Continue"));

    const how = screen.getByLabelText("What happens now");
    expect(how).toHaveValue("draft");
    fireEvent.change(how, { target: { value: "direct" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Turn on" }).at(-1)!);
    expect(await screen.findByText("The connection is on")).toBeInTheDocument();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]?.[0]).toMatchObject({
      artifact: "webhook_inbound",
      save_mode: "direct",
      target_resource_key: "shipments",
      workflow_binding: {
        mode: "attach_existing",
        workflow_template_id: WORKFLOW,
      },
      mapping_config: {
        transforms: { reference: "trim" },
        field_mappings: {
          reference: ["$.order.id", "$.id"],
          status: "$.order.total",
        },
      },
    });
  });

  test("nothing can change while checking, and changing a match afterwards drops the check", async () => {
    let answer: (value: unknown) => void = () => undefined;
    preview.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    await renderPortal(
      <MappingStudio artifact="webhook_inbound" context={context} />,
    );
    await toMatch();
    fireEvent.click(button("Check the connection"));
    await waitFor(() => expect(preview).toHaveBeenCalledTimes(1));
    expect(button("Change")).toBeDisabled();
    expect(screen.getByLabelText("Where order.total goes")).toBeDisabled();

    answer({ review: review(0), save_modes: { direct_allowed: true } });
    await screen.findByText("Everything is ready");
    expect(screen.getByRole("button", { name: /Turn on/ })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: /Match fields/ }));
    fireEvent.change(screen.getByLabelText("Where order.total goes"), {
      target: { value: "status" },
    });
    expect(screen.queryByRole("button", { name: /Turn on/ })).toBeNull();
  });

  test("broken JSON is said plainly and nothing is sent", async () => {
    await renderPortal(
      <MappingStudio artifact="webhook_inbound" context={context} />,
      { locale: "ar" },
    );
    const box = await screen.findByLabelText("الصق عينة من البيانات");
    await waitFor(() => expect(screen.getByLabelText("ينشئ")).toBeEnabled());
    fireEvent.change(box, { target: { value: "{" } });
    fireEvent.click(button("متابعة"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "أحد مربعات JSON غير مكتمل",
    );
    expect(parse).not.toHaveBeenCalled();
    expect(box).toHaveValue("{");
  });

  test("reads the example at a path", () => {
    expect(
      valueAt({ order: { items: [{ sku: "S1" }] } }, "$.order.items[*].sku"),
    ).toBe("S1");
    expect(valueAt({}, "$.missing.path")).toBe("");
  });
});
