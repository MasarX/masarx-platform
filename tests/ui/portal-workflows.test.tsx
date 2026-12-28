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
import { webhookWorkflows } from "../../apps/portal/app/workflows/_parts/template-view";
import { TemplateList } from "../../apps/portal/app/workflows/_parts/template-list";
import { readCondition, writeCondition } from "../../apps/portal/app/workflows/_parts/conditions";
import { StartsWhen } from "../../apps/portal/app/workflows/_parts/starts-when";
import { AddStep } from "../../apps/portal/app/workflows/_parts/step-add";
import { readStep, stepPatch } from "../../apps/portal/app/workflows/_parts/step-form";
import { TemplateSteps } from "../../apps/portal/app/workflows/_parts/template-steps";
import { readSchedule, writeSchedule, zoneChoices, zoneLabel } from "../../apps/portal/app/workflows/_parts/trigger-model";
import { tookParts } from "../../apps/portal/app/workflows/_parts/took";
import { mergeTrace } from "../../apps/portal/app/workflows/_parts/trace-events";

const areas = ["kit", "reviews", "runs", "templates", "trace"];
const messages = (locale: "en" | "ar") => ({
  portal: Object.fromEntries(areas.map((area) => [area, require(`../../apps/portal/messages/areas/${locale}/${area}.json`)])),
});

function show(node: React.ReactNode, { locale = "en" as "en" | "ar", capabilities = ["*"], scopeType = "tenant" as "platform" | "tenant" | "client" | "sender" | null } = {}) {
  return render(
    <NextIntlClientProvider locale={locale} messages={messages(locale)} timeZone="UTC">
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToastHost>
          <PortalContextProvider value={{ basePath: "/portal", userId: "user-1", timeZone: "UTC", organization: null, scopeType, scopeId: null, capabilities }}>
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
    ui({ reorderResource, listResource: jest.fn().mockResolvedValue({ items: [] }) });
    show(<TemplateSteps templateId="t" steps={[step("a"), step("b")]} editable />);
    fireEvent.click(screen.getAllByRole("listitem")[0]!.querySelector("button")!);
    fireEvent.click(screen.getByRole("button", { name: "Move down" }));
    fireEvent.click(await screen.findByText("Save order", { selector: "button, button *" }));
    await waitFor(() => expect(reorderResource).toHaveBeenCalledWith({ resource: "workflow_template_steps", ids: ["b", "a"] }));
  });

  it("offers no changes when the workflow cannot be edited", () => {
    ui({ listResource: jest.fn().mockResolvedValue({ items: [] }) });
    show(<TemplateSteps templateId="t" steps={[step("a")]} editable={false} />);
    fireEvent.click(screen.getAllByRole("listitem")[0]!.querySelector("button")!);
    expect(screen.queryByRole("button", { name: "Add step" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove step" })).toBeNull();
  });

  it("filters AddStep handlers by scope and capability so client users only see allowed steps", async () => {
    const handlers = [
      { handler_key: "address_intake", ui_label: "Address intake" },
      { handler_key: "barcode_generate", ui_label: "Barcode generate" },
      { handler_key: "context_require", ui_label: "Context require" },
      { handler_key: "finance_transfer", ui_label: "Finance transfer" },
      { handler_key: "shipment_create", ui_label: "Shipment create" },
    ];
    ui({ listResource: jest.fn().mockResolvedValue({ items: handlers, total: handlers.length }) });

    const { unmount } = show(
      <AddStep templateId="t" ids={[]} at={null} onClose={jest.fn()} onAdded={jest.fn()} />,
      { scopeType: "client", capabilities: ["workflow_runs.read", "workflow_runs.write", "shipments.create"] },
    );
    expect(await screen.findAllByRole("listitem")).toHaveLength(2);
    const clientLabels = screen.getAllByRole("listitem").map((item) => item.textContent);
    expect(clientLabels.join(" | ")).not.toMatch(/address intake|finance transfer|shipment create/i);
    unmount();

    show(
      <AddStep templateId="t" ids={[]} at={null} onClose={jest.fn()} onAdded={jest.fn()} />,
      { scopeType: "tenant", capabilities: ["workflow_runs.read", "workflow_runs.write", "shipments.write"] },
    );
    expect(await screen.findAllByRole("listitem")).toHaveLength(3);
  });
});

describe("conditions", () => {
  const stored = { and: [{ "==": [{ var: "shipment.status" }, "failed"] }, { ">": [{ var: "cod.amount" }, 500] }, { in: [{ var: "zone" }, ["1", 2]] }, { "!!": [{ var: "client.name" }] }] };

  it("turns a stored condition into rules and back without changing it", () => {
    expect(readCondition(stored)?.rules.map((rule) => rule.operator)).toEqual(["is", "more", "oneOf", "filled"]);
    expect(writeCondition(readCondition(stored)!)).toEqual(stored);
    const row = step("a", { condition_jsonlogic: stored });
    expect(stepPatch(row, readStep(row))).toEqual({});
  });

  it("keeps what the rules cannot say as code, and refuses an unfinished rule", () => {
    const nested = { or: [{ and: [{ "==": [{ var: "a" }, 1] }] }, { "==": [{ var: "b" }, 2] }] };
    expect(readCondition(nested)).toBeNull();
    const row = step("a", { condition_jsonlogic: nested });
    expect(stepPatch(row, readStep(row))).toEqual({});
    expect(stepPatch(row, { ...readStep(row), conditionCode: "{" })).toBeNull();
    const plain = step("b");
    const rule = { field: "cod.amount", operator: "is" as const, value: "" };
    expect(stepPatch(plain, { ...readStep(plain), condition: { match: "all", rules: [rule] } })).toBeNull();
    expect(stepPatch(plain, { ...readStep(plain), condition: { match: "all", rules: [{ ...rule, value: "12" }] } })).toEqual({ condition_jsonlogic: { "==": [{ var: "cod.amount" }, 12] } });
  });

  it("removes a setting that was emptied", () => {
    const row = step("a", { metadata: { max_retries: 3, action: "stop" } });
    expect(stepPatch(row, { ...readStep(row), settings: { max_retries: "", action: "stop" } })).toEqual({ metadata: { action: "stop" } });
  });
});

describe("schedules", () => {
  it("reads every stored shape and says which field is wrong", () => {
    expect(readSchedule({ type: "interval", every_seconds: 7200 }, "UTC")).toMatchObject({ kind: "interval", every: "2", unit: "hours" });
    const weekly = readSchedule({ type: "weekly", weekday: 2, hour: 7, minute: 5, timezone: "Asia/Riyadh" }, "UTC");
    expect(writeSchedule(weekly)).toEqual({ schedule: { type: "weekly", days_of_week: [2], at_time: "07:05", timezone: "Asia/Riyadh" } });
    expect(writeSchedule({ ...weekly, days: [] })).toEqual({ wrong: "days" });
    expect(writeSchedule({ ...weekly, kind: "interval", every: "0" })).toEqual({ wrong: "every" });
  });

  it("offers every time zone, the organization's first, with a name in both languages", () => {
    const zones = zoneChoices("Africa/Algiers", "Europe/Paris");
    expect(zones.slice(0, 3)).toEqual(["Africa/Algiers", "Europe/Paris", "UTC"]);
    expect(new Set(zones).size).toBe(zones.length);
    expect(zones).toContain("America/New_York");
    expect(zoneLabel("Europe/Paris", "en")).toMatch(/^France Time · .*Europe\/Paris/);
    expect(zoneLabel("Europe/Paris", "ar")).toMatch(/^توقيت فرنسا · /);
    expect(zoneLabel("Not/AZone", "en")).toBe("Not/AZone");
  });

  const source = (data: Record<string, unknown>[] = []) => ({ data, isPending: false, error: null, refetch: jest.fn() });
  const starts = (rows: Record<string, unknown>[], capabilities?: string[]) =>
    show(<StartsWhen templateId="t" active guide={null} schedules={source(rows)} incoming={source()} outgoing={source()} messages={source()} messagesBlocked />, { capabilities });

  it("turns a schedule off, and runs it straight away", async () => {
    const updateResource = jest.fn().mockResolvedValue({});
    const runWorkflowScheduleTrigger = jest.fn().mockResolvedValue({ workflow_run_id: "r1" });
    ui({ updateResource, runWorkflowScheduleTrigger, listResource: jest.fn().mockResolvedValue({ items: [] }) });
    starts([{ id: "s", enabled: true, schedule: { type: "daily", at_time: "09:00", timezone: "UTC" } }]);
    fireEvent.click(screen.getByRole("button", { name: /Every day at 9:00/ }));
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/portal/workflows/runs/r1"));
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(updateResource).toHaveBeenCalledWith({ resource: "workflow_schedule_triggers", id: "s", patch: { enabled: false } }));
  });

  it("shows a reader the schedules without anything to change", () => {
    ui({ listResource: jest.fn().mockResolvedValue({ items: [] }) });
    starts([{ id: "s", enabled: true, schedule: { type: "daily", at_time: "09:00" } }], ["workflow_runs.read"]);
    fireEvent.click(screen.getByRole("button", { name: /Every day/ }));
    for (const name of ["Edit", "Run now", "Remove", "On a schedule"]) expect(screen.queryByRole("button", { name })).toBeNull();
  });
});

it("finds a workflow a webhook source starts for one kind of message", () => {
  expect(webhookWorkflows({ workflow: { template_id: "a" } })).toEqual(["a"]);
  expect(webhookWorkflows({ workflow: { templates_by_intent: { "shipment.create": { template_id: "b" }, "shipment.delete": null } } })).toEqual(["b"]);
  expect(webhookWorkflows(null)).toEqual([]);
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

it("copies a workflow", async () => {
  const createWorkflowTemplate = jest.fn().mockResolvedValue({ workflow_template_id: "new-1" });
  ui({ createWorkflowTemplate, listResource: jest.fn().mockResolvedValue({ items: [{ id: "t-1", name: "route_plan_apply" }], total: 1 }) });
  show(<TemplateCreate cloneId="t-1" />);
  await waitFor(() => expect(screen.getByTestId("portal-workflow-template-create-clone")).toHaveValue("t-1"));
  fireEvent.change(screen.getByTestId("portal-workflow-template-create-name"), { target: { value: "Mine" } });
  fireEvent.click(screen.getByTestId("portal-workflow-template-create-submit"));
  await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/portal/workflows/templates/new-1"));
  expect(createWorkflowTemplate).toHaveBeenCalledWith({ name: "Mine", description: null, cloneFrom: "t-1" });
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
