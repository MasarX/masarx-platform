jest.mock("@masarx/api", () => ({ ...jest.requireActual("@masarx/api"), createUiClient: jest.fn() }));
const mockPush = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: mockPush, refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/workflows",
}));

import type React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import { createUiClient } from "@masarx/api";
import { ToastHost } from "@masarx/ui/client";
import { PortalContextProvider } from "../../apps/portal/app/_kit/client";
import { groupSameSteps } from "../../apps/portal/app/workflows/_parts/duplicates";
import { readable, splitWorkflowName } from "../../apps/portal/app/workflows/_parts/names";
import { DecisionDialog } from "../../apps/portal/app/workflows/_parts/review-parts";
import { againInput } from "../../apps/portal/app/workflows/_parts/run-again";
import { parseInput } from "../../apps/portal/app/workflows/_parts/run-dialog";
import { StatusDialog } from "../../apps/portal/app/workflows/_parts/status-dialog";
import { TemplateCreate } from "../../apps/portal/app/workflows/_parts/template-create";
import { TemplateList } from "../../apps/portal/app/workflows/_parts/template-list";
import { stepPatch, readStep, TemplateSteps } from "../../apps/portal/app/workflows/_parts/template-steps";
import { tookParts } from "../../apps/portal/app/workflows/_parts/took";
import { mergeTrace } from "../../apps/portal/app/workflows/_parts/trace-events";

const areas = ["kit", "reviews", "runs", "templates", "trace"];
const messages = (locale: "en" | "ar") => ({
  portal: Object.fromEntries(areas.map((area) => [area, require(`../../apps/portal/messages/areas/${locale}/${area}.json`)])),
});

function show(node: React.ReactNode, { locale = "en" as "en" | "ar", capabilities = ["*"] } = {}) {
  return render(
    <NextIntlClientProvider locale={locale} messages={messages(locale)} timeZone="UTC">
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToastHost>
          <PortalContextProvider value={{ basePath: "/portal", timeZone: "UTC", organization: null, scopeType: "tenant", scopeId: null, capabilities }}>
            {node}
          </PortalContextProvider>
        </ToastHost>
      </QueryClientProvider>
    </NextIntlClientProvider>
  );
}

const ui = (client: Record<string, unknown>) => (createUiClient as jest.Mock).mockReturnValue(client);
const step = (id: string, extra = {}) => ({
  id, operation_name: "zone_assign", handler_key: "zone_assign", transition_condition: "success", enabled: true, manual_action_required: false, ...extra,
});

describe("workflow names", () => {
  it("splits stored names and leaves typed names alone", () => {
    expect(splitWorkflowName("workflow_binding.marketing_lead.review_requested.v1__tenant__ab12")).toEqual({ kind: "event", event: "marketing_lead", stage: "review_requested" });
    expect(splitWorkflowName("route_plan_apply_v2")).toEqual({ kind: "code", code: "route_plan_apply", version: 2 });
    expect(splitWorkflowName("Riyadh Follow-up")).toEqual({ kind: "typed", text: "Riyadh Follow-up" });
    expect(readable("new_code")).toBe("New code");
  });
});

describe("run helpers", () => {
  it("measures how long a run took", () => {
    expect(tookParts("2026-01-01T00:00:00Z", "2026-01-01T00:01:05Z")).toEqual({ unit: "minutes", value: 1, rest: 5 });
    expect(tookParts("2026-01-01T00:00:00Z", null)).toBeNull();
  });
  it("accepts only a JSON object as input", () => {
    expect(parseInput(" ")).toEqual({});
    expect(parseInput('{"a":1}')).toEqual({ a: 1 });
    expect(parseInput("[1]")).toBeNull();
    expect(parseInput("{a}")).toBeNull();
  });
  it("marks a repeated run with the run it replaces", () => {
    const input = againInput(
      { id: "run-1", workflow_template_id: "t-1", payload: { shipment_id: "s-1" } },
      [{ id: "s", workflow_run_id: "run-1", workflow_template_step_id: "ts-1", operation_name: "zone_assign", step_status: "failed", sequence_order: 1 }]
    );
    expect(input).toMatchObject({ shipment_id: "s-1" });
    expect(JSON.stringify(input)).toContain("run-1");
  });
});

it("groups workflows only when their steps are the same", () => {
  const rows = [{ id: "a", steps_checksum: "x" }, { id: "b", steps_checksum: "y" }, { id: "c", steps_checksum: "x" }, { id: "d" }, { id: "e" }];
  expect(groupSameSteps(rows).map((group) => group.map((row) => row.id))).toEqual([["a", "c"]]);
});

it("reads the three trace lists as one, oldest first, and finds the problems", () => {
  const rows = mergeTrace({
    observability_events: [
      { event_id: "e", event_time: "2026-01-01T00:00:03Z", status: "failed", metadata: { decision_point: "step_decision", decision_inputs: { handler_key: "zone_assign" }, decision_reason: "Workflow decision recorded" } },
    ],
    domain_events: [{ id: "d", created_at: "2026-01-01T00:00:02Z", event_type: "zone.created", status: "processed" }],
    workflow_runs: [{ id: "r", started_at: "2026-01-01T00:00:01Z", workflow_status: "completed", workflow_template_id: "t" }],
  });
  expect(rows.map((row) => [row.kind, row.code, row.problem, row.note])).toEqual([
    ["run", "t", false, ""],
    ["change", "zone_created", false, ""],
    ["step", "zone_assign", true, ""],
  ]);
  expect(mergeTrace(null)).toEqual([]);
});

describe("steps", () => {
  it("sends only what changed and refuses a wait that is not a whole number", () => {
    const row = step("a", { next_operation_delay_seconds: 5 });
    expect(stepPatch(row, readStep(row))).toEqual({});
    expect(stepPatch(row, { ...readStep(row), wait: "", on: false })).toEqual({ next_operation_delay_seconds: null, enabled: false });
    expect(stepPatch(row, { ...readStep(row), wait: "1.5" })).toBeNull();
  });

  it("saves a new order in one call", async () => {
    const reorderResource = jest.fn().mockResolvedValue({});
    ui({ reorderResource });
    show(<TemplateSteps templateId="t" steps={[step("a"), step("b")]} editable onMore={jest.fn()} />);
    fireEvent.click(screen.getAllByRole("listitem")[0]!.querySelector("button")!);
    fireEvent.click(screen.getByRole("button", { name: "Move down" }));
    fireEvent.click(await screen.findByText("Save order", { selector: "button, button *" }));
    await waitFor(() => expect(reorderResource).toHaveBeenCalledWith({ resource: "workflow_template_steps", ids: ["b", "a"] }));
  });

  it("offers no changes when the workflow cannot be edited", () => {
    show(<TemplateSteps templateId="t" steps={[step("a")]} editable={false} onMore={jest.fn()} />);
    fireEvent.click(screen.getAllByRole("listitem")[0]!.querySelector("button")!);
    expect(screen.queryByRole("button", { name: "Add step" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove step" })).toBeNull();
  });
});

describe("decisions", () => {
  const dialog = (tasks: { id: string }[], onClose = jest.fn()) => {
    show(<DecisionDialog tasks={tasks} outcome="approved" onClose={onClose} testIdPrefix="x" />);
    fireEvent.change(screen.getByTestId("x-resolve-notes"), { target: { value: " Checked " } });
    fireEvent.click(screen.getByTestId("x-resolve-submit"));
    return onClose;
  };

  it("sends the reason and closes", async () => {
    const resolveManualReviewTask = jest.fn().mockResolvedValue({ resolution_outcome: "approved" });
    ui({ resolveManualReviewTask });
    const onClose = dialog([{ id: "1" }]);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(resolveManualReviewTask).toHaveBeenCalledWith("1", "approved", "Checked");
  });

  it("carries on past a refusal, then says how many failed and keeps the reason", async () => {
    const resolveManualReviewTask = jest.fn().mockRejectedValueOnce(new Error("no")).mockResolvedValue({ resolution_outcome: "approved" });
    ui({ resolveManualReviewTask });
    const onClose = dialog([{ id: "1" }, { id: "2" }]);
    expect(await screen.findByRole("alert")).toHaveTextContent("1 of 2 were not decided");
    expect(resolveManualReviewTask).toHaveBeenCalledTimes(2);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId("x-resolve-notes")).toHaveValue(" Checked ");
  });

  it("says so when someone else decided first", async () => {
    ui({ resolveManualReviewTask: jest.fn().mockResolvedValue({ resolution_outcome: "rejected" }) });
    dialog([{ id: "1" }]);
    expect(await screen.findByText(/Someone had already decided/)).toBeInTheDocument();
  });
});

it("does not change a workflow's status without a reason", async () => {
  const setWorkflowTemplateStatus = jest.fn().mockResolvedValue({});
  ui({ setWorkflowTemplateStatus });
  show(<StatusDialog open onClose={jest.fn()} templateId="t" current="draft" target="active" allowActive testIdPrefix="x" />);
  fireEvent.click(screen.getByTestId("x-status-submit"));
  expect(await screen.findByText(/Write a reason/)).toBeInTheDocument();
  expect(setWorkflowTemplateStatus).not.toHaveBeenCalled();
  fireEvent.change(screen.getByTestId("x-status-reason"), { target: { value: "Ready" } });
  fireEvent.click(screen.getByTestId("x-status-submit"));
  await waitFor(() => expect(setWorkflowTemplateStatus).toHaveBeenCalledWith({ workflowTemplateId: "t", status: "active", reason: "Ready" }));
});

it("copies a workflow through the call that keeps each step's handler", async () => {
  const rpc = jest.fn().mockResolvedValue({ workflow_template_id: "new-1" });
  ui({ rpc, listResource: jest.fn().mockResolvedValue({ items: [{ id: "t-1", name: "route_plan_apply" }], total: 1 }) });
  show(<TemplateCreate cloneId="t-1" />);
  await waitFor(() => expect(screen.getByTestId("portal-workflow-template-create-clone")).toHaveValue("t-1"));
  fireEvent.change(screen.getByTestId("portal-workflow-template-create-name"), { target: { value: "Mine" } });
  fireEvent.click(screen.getByTestId("portal-workflow-template-create-submit"));
  await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/portal/workflows/templates/new-1"));
  expect(rpc).toHaveBeenCalledWith("ui_create_workflow_template_v1", { p_args: { name: "Mine", description: null, clone_from: "t-1" } });
});

describe("template list in Arabic", () => {
  it("links to its other pages and names workflows in Arabic", async () => {
    ui({ listResource: jest.fn().mockResolvedValue({ items: [{ id: "t-1", name: "route_plan_apply", status: "active", scope_type: "global", version: 1 }], total: 1 }) });
    show(<TemplateList />, { locale: "ar" });
    expect((await screen.findAllByText("تطبيق خطة المسارات")).length).toBeGreaterThan(0);
    expect(screen.getByRole("link", { name: "متى تعمل" })).toHaveAttribute("href", "/portal/workflows/bindings");
  });
  it("reads nothing for a role without access", () => {
    const listResource = jest.fn();
    ui({ listResource });
    show(<TemplateList />, { locale: "ar", capabilities: [] });
    expect(screen.getByTestId("portal-workflow-templates-blocked")).toBeInTheDocument();
    expect(listResource).not.toHaveBeenCalled();
  });
});

it("has the same words in both languages", () => {
  const keys = (value: unknown, path = ""): string[] =>
    value && typeof value === "object" ? Object.entries(value).flatMap(([key, child]) => keys(child, `${path}.${key}`)) : [path];
  expect(keys(messages("ar")).sort()).toEqual(keys(messages("en")).sort());
});
