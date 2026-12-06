/** @jest-environment jsdom */
import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";

import {
  mapFieldopsSupervisorQueueEnvelope,
  MobileV2RpcProvider,
  type MobileV2RpcContext,
  useFieldopsSupervisorQueueRpc,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import {
  MobileV2SupervisorScreen,
  type MobileV2SupervisorItem,
  type MobileV2SupervisorScreenProps,
} from "../../../apps/fieldops/src/mobile-v2-supervisor-screen";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => ({
  ...jest.requireActual("react-native-web"),
  BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
}));
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => {
  const web = jest.requireActual<{ unstable_createElement: (type: string, props: object) => unknown }>("react-native-web");
  const Shape = () => null;
  return {
    __esModule: true,
    default: (props: object) => web.unstable_createElement("svg", props),
    Circle: Shape,
    Defs: Shape,
    G: Shape,
    Path: Shape,
    Pattern: Shape,
    Rect: Shape,
    Text: Shape,
  };
});
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock("../../../apps/fieldops/src/mobile-reduced-motion", () => ({
  useReducedMotion: () => true,
}));

const now = 1_800_000_000_000;
const item: MobileV2SupervisorItem = {
  id: "incident:10000000-0000-4000-8000-000000000001",
  kind: "incident",
  driver: "Fixture driver",
  ref: "INC-fixture",
  atMs: now - 120_000,
  detail: "Fixture incident",
};
const fixture: MobileV2SupervisorScreenProps = {
  theme: MOBILE_V2_THEMES.hivis,
  supervisorName: "Fixture supervisor",
  activeId: item.id,
  queue: [item],
  forceLayout: "stack",
};

test("accepts only an explicit approval capability from the live queue", () => {
  expect(mapFieldopsSupervisorQueueEnvelope({ queue: [], can_decide: true }).canDecide).toBe(true);
  expect(mapFieldopsSupervisorQueueEnvelope({ queue: [] }).canDecide).toBe(false);
  expect(mapFieldopsSupervisorQueueEnvelope({ queue: [], can_decide: "true" }).canDecide).toBe(false);
});

test.each([
  ["en-SA", "Approve", "approve", "Reason (required)", "Save decision", "Approval saved."],
  ["en-SA", "Reject", "reject", "Reason (required)", "Save decision", "Rejection saved."],
  ["ar-SA", "طلب توضيح", "clarify", "السبب (مطلوب)", "حفظ القرار", "تم حفظ قرار طلب التوضيح."],
] as const)("records the selected decision in %s using %s", async (locale, actionLabel, action, reasonLabel, saveLabel, result) => {
  const onDecide = jest.fn().mockResolvedValue(true);
  const props = { ...fixture, locale, onDecide };
  const { rerender } = render(React.createElement(MobileV2SupervisorScreen, props));

  fireEvent.click(screen.getByRole("button", { name: actionLabel }));
  const submit = screen.getByRole("button", { name: saveLabel });
  fireEvent.change(screen.getByLabelText(reasonLabel), { target: { value: "  " } });
  expect(submit.getAttribute("aria-disabled")).toBe("true");
  expect(onDecide).not.toHaveBeenCalled();

  fireEvent.change(screen.getByLabelText(reasonLabel), { target: { value: "  Reviewed the incident  " } });
  fireEvent.click(submit);
  expect(onDecide).toHaveBeenCalledTimes(1);
  expect(onDecide).toHaveBeenCalledWith(item.id, action, "Reviewed the incident", expect.any(String));
  expect(await screen.findByText(result)).toBeTruthy();

  rerender(React.createElement(MobileV2SupervisorScreen, { ...props, queue: [] }));
  expect(screen.queryByRole("button", { name: actionLabel })).toBeNull();
  expect(screen.getByText(result)).toBeTruthy();
});

test("retains the reason on a failed write and offers a refresh after a saved decision", async () => {
  const onDecide = jest.fn().mockRejectedValueOnce(new Error("write failed")).mockResolvedValueOnce(false);
  const onRefresh = jest.fn().mockResolvedValue(true);
  render(React.createElement(MobileV2SupervisorScreen, { ...fixture, onDecide, onRefresh }));

  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  const reason = screen.getByLabelText<HTMLInputElement>("Reason (required)");
  fireEvent.change(reason, { target: { value: "Reviewed" } });
  fireEvent.click(screen.getByRole("button", { name: "Save decision" }));

  expect(await screen.findByText(/unable to confirm the decision/i)).toBeTruthy();
  expect(reason.value).toBe("Reviewed");
  expect(screen.queryByText("Approval saved.")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Save decision" }));
  expect(await screen.findByText(/approval saved.*queue could not be refreshed/i)).toBeTruthy();
  expect(onDecide.mock.calls[1]).toEqual(onDecide.mock.calls[0]);
  fireEvent.click(screen.getByRole("button", { name: "Refresh queue" }));
  expect(onRefresh).toHaveBeenCalledTimes(1);
  expect(await screen.findByText("Approval saved.")).toBeTruthy();
});

test("hides actions without permission and disables showcase actions", () => {
  const { rerender } = render(React.createElement(MobileV2SupervisorScreen, fixture));
  for (const label of ["Approve", "Ask for clarification", "Reject"]) {
    expect(screen.queryByRole("button", { name: label })).toBeNull();
  }

  rerender(React.createElement(MobileV2SupervisorScreen, { ...fixture, showDemoActions: true }));
  for (const label of ["Approve", "Ask for clarification", "Reject"]) {
    const button = screen.getByRole("button", { name: label });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(button);
  }
  expect(screen.queryByLabelText("Reason (required)")).toBeNull();
});

test("allows another clarification after reload and records a received answer", async () => {
  const onDecide = jest.fn().mockResolvedValue(true);
  const props = { ...fixture, onDecide };
  const { rerender } = render(React.createElement(MobileV2SupervisorScreen, props));

  async function askForClarification() {
    fireEvent.click(screen.getByRole("button", { name: "Ask for clarification" }));
    fireEvent.change(screen.getByLabelText("Reason (required)"), { target: { value: "When did it happen?" } });
    fireEvent.click(screen.getByRole("button", { name: "Save decision" }));
    expect(await screen.findByText("Clarification decision saved.")).toBeTruthy();
  }

  await askForClarification();
  rerender(React.createElement(MobileV2SupervisorScreen, { ...props, queue: [{ ...item, reviewState: "clarify" }] }));
  expect(screen.getByRole("button", { name: /Clarification requested/ })).toBeTruthy();
  await askForClarification();
  expect(onDecide.mock.calls[1].slice(0, 3)).toEqual(onDecide.mock.calls[0].slice(0, 3));
  expect(onDecide.mock.calls[1][3]).not.toBe(onDecide.mock.calls[0][3]);

  fireEvent.click(screen.getByRole("button", { name: "Record received answer" }));
  fireEvent.change(screen.getByLabelText("Answer (required)"), { target: { value: "During loading" } });
  fireEvent.click(screen.getByRole("button", { name: "Save decision" }));
  expect(onDecide).toHaveBeenLastCalledWith(item.id, "answer", "During loading", expect.any(String));
  expect(await screen.findByText("Clarification answer saved.")).toBeTruthy();

  rerender(React.createElement(MobileV2SupervisorScreen, { ...props, queue: [{ ...item, reviewState: "answer" }] }));
  expect(screen.getByRole("button", { name: /Clarification received/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Reject" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Record received answer" })).toBeNull();
});

test("formats the queue age with Arabic-Indic digits", () => {
  const clock = jest.spyOn(Date, "now").mockReturnValue(now);
  try {
    const { rerender } = render(
      React.createElement(MobileV2SupervisorScreen, { ...fixture, locale: "ar-SA", timeZone: "Asia/Riyadh" }),
    );
    expect(screen.getAllByText("قبل دقيقتين")).toHaveLength(2);
    rerender(
      React.createElement(MobileV2SupervisorScreen, {
        ...fixture,
        locale: "ar-SA",
        timeZone: "Asia/Riyadh",
        queue: [{ ...item, atMs: now - 180_000 }],
      }),
    );
    expect(screen.getAllByText("قبل ٣ دقائق")).toHaveLength(2);
  } finally {
    clock.mockRestore();
  }
});

test.each([
  ["en", "Route run pending review", /^Route run pending review · Nov 17, 2026$/, "Vehicle breakdown", "Severity: Medium"],
  ["ar-SA", "جولة المسار بانتظار المراجعة", /^جولة المسار بانتظار المراجعة · ١٧ .+ ٢٠٢٦$/, "عطل في المركبة", "درجة الخطورة: متوسطة"],
  ["ar-AE", "جولة المسار بانتظار المراجعة", /^جولة المسار بانتظار المراجعة · 17 .+ 2026$/, "عطل في المركبة", "درجة الخطورة: متوسطة"],
] as const)("localizes route and incident details after a fresh queue read in %s", async (locale, routeStatus, routeDetail, incidentLabel, severityLabel) => {
  const route = {
    id: "run:fixture",
    kind: "route_change",
    driver: "Fixture driver",
    ref: "RUN-1234",
    atMs: now,
    detail: "Route run awaiting review · pending_review · 2026-11-17",
    routeStatus: "pending_review",
    plannedDate: "2026-11-17",
  };
  const statement = "  Parcel 123 at gate 4\nالطرد عند البوابة  ";
  const incident = {
    ...item,
    detail: "breakdown · severity med · legacy statement",
    incidentType: "breakdown",
    severity: "med",
    statement,
  };
  const rpc = jest.fn().mockResolvedValue({
    data: { queue: [route, incident], active_id: route.id },
    error: null,
  });
  const supabase = { rpc, schema: () => ({ rpc }) } as unknown as MobileV2RpcContext["supabase"];
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(QueryClientProvider, { client: queryClient },
      React.createElement(MobileV2RpcProvider, { value: { supabase, activeRole: "supervisor" }, children }),
    );

  const { result, unmount } = renderHook(
    () => useFieldopsSupervisorQueueRpc({ fallback: mapFieldopsSupervisorQueueEnvelope({ queue: [] }) }),
    { wrapper },
  );
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(rpc.mock.calls).toEqual([["resolve_fieldops_supervisor_queue_v1", {
    p_active_role: "supervisor",
    p_context: {},
  }]]);
  const props = { ...fixture, locale, ...result.current.data! };
  unmount();
  queryClient.clear();

  const { rerender } = render(React.createElement(MobileV2SupervisorScreen, props));
  expect(screen.getByText(routeDetail)).toBeTruthy();
  expect(screen.getByText(route.ref)).toBeTruthy();
  expect(screen.queryByText(route.detail)).toBeNull();

  const dateFormat = jest.spyOn(Intl, "DateTimeFormat").mockImplementation(() => {
    throw new RangeError("Unsupported Intl options");
  });
  try {
    rerender(React.createElement(MobileV2SupervisorScreen, props));
    expect(screen.getByText(routeStatus)).toBeTruthy();
    expect(screen.queryByText(routeDetail)).toBeNull();
  } finally {
    dateFormat.mockRestore();
  }

  rerender(React.createElement(MobileV2SupervisorScreen, { ...props, activeId: incident.id }));
  expect(screen.getByText(incidentLabel + " · " + severityLabel + " · " + statement, {
    normalizer: (text) => text,
  })).toBeTruthy();
  expect(screen.queryByText(incident.detail)).toBeNull();

  const customType = "custom_policy_type";
  rerender(React.createElement(MobileV2SupervisorScreen, {
    ...props,
    activeId: incident.id,
    queue: [route, { ...incident, incidentType: customType }],
  }));
  expect(screen.getByText(severityLabel + " · " + statement, { normalizer: (text) => text })).toBeTruthy();
  expect(screen.queryByText(new RegExp(customType))).toBeNull();
});
