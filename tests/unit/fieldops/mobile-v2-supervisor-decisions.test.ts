/** @jest-environment jsdom */
import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";

import { parseMobileV2IncidentTypeList } from "../../../apps/fieldops/src/mobile-v2-incident-types";
import {
  mapFieldopsSupervisorQueueEnvelope,
  MobileV2RpcProvider,
  type MobileV2RpcContext,
  useFieldopsIncidentTypesRpc,
  useFieldopsSupervisorQueueRpc,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import {
  MobileV2SupervisorScreen,
  type MobileV2SupervisorItem,
  type MobileV2SupervisorScreenProps,
} from "../../../apps/fieldops/src/mobile-v2-supervisor-screen";
import { localizeMobileV2SupervisorDetail } from "../../../apps/fieldops/src/mobile-v2-server-text";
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
  timeZone: null,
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
  ["en-SA", "Approve", "approve", "Reason (required)", "Save decision", "Approved."],
  ["en-SA", "Reject", "reject", "Reason (required)", "Save decision", "Rejected."],
  ["ar-SA", "سؤال السائق", "clarify", "السبب (مطلوب)", "حفظ القرار", "حُفظ السؤال."],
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

  expect(await screen.findByText("The decision was not saved. Check your connection and try again.")).toBeTruthy();
  expect(reason.value).toBe("Reviewed");
  expect(screen.queryByText("Approved.")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Save decision" }));
  expect(await screen.findByText("Approved. The list did not refresh.")).toBeTruthy();
  expect(onDecide.mock.calls[1]).toEqual(onDecide.mock.calls[0]);
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(onRefresh).toHaveBeenCalledTimes(1);
  expect(await screen.findByText("Approved.")).toBeTruthy();
});

test("hides actions without permission; a showcase decision takes the request off the sample list", async () => {
  const { rerender } = render(React.createElement(MobileV2SupervisorScreen, fixture));
  for (const label of ["Approve", "Ask the driver", "Reject"]) {
    expect(screen.queryByRole("button", { name: label })).toBeNull();
  }

  rerender(React.createElement(MobileV2SupervisorScreen, { ...fixture, showDemoActions: true }));
  for (const label of ["Approve", "Ask the driver", "Reject"]) {
    expect(screen.getByRole("button", { name: label })).toBeTruthy();
  }
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  fireEvent.change(screen.getByLabelText("Reason (required)"), { target: { value: "Reviewed" } });
  fireEvent.click(screen.getByRole("button", { name: "Save decision" }));
  expect(await screen.findByText("Nothing to approve")).toBeTruthy();
});

test("allows another clarification after reload and records a received answer", async () => {
  const onDecide = jest.fn().mockResolvedValue(true);
  const props = { ...fixture, onDecide };
  const { rerender } = render(React.createElement(MobileV2SupervisorScreen, props));

  async function askForClarification() {
    fireEvent.click(screen.getByRole("button", { name: "Ask the driver" }));
    fireEvent.change(screen.getByLabelText("Reason (required)"), { target: { value: "When did it happen?" } });
    fireEvent.click(screen.getByRole("button", { name: "Save decision" }));
    expect(await screen.findByText("Question saved.")).toBeTruthy();
  }

  await askForClarification();
  rerender(React.createElement(MobileV2SupervisorScreen, { ...props, queue: [{ ...item, reviewState: "clarify" }] }));
  expect(screen.getByText("Waiting for an answer")).toBeTruthy();
  await askForClarification();
  expect(onDecide.mock.calls[1].slice(0, 3)).toEqual(onDecide.mock.calls[0].slice(0, 3));
  expect(onDecide.mock.calls[1][3]).not.toBe(onDecide.mock.calls[0][3]);

  fireEvent.click(screen.getByRole("button", { name: "Record the answer" }));
  fireEvent.change(screen.getByLabelText("Answer (required)"), { target: { value: "During loading" } });
  fireEvent.click(screen.getByRole("button", { name: "Save decision" }));
  expect(onDecide).toHaveBeenLastCalledWith(item.id, "answer", "During loading", expect.any(String));
  expect(await screen.findByText("Answer saved.")).toBeTruthy();

  rerender(React.createElement(MobileV2SupervisorScreen, { ...props, queue: [{ ...item, reviewState: "answer" }] }));
  expect(screen.getByText("Answer received")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Reject" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Record the answer" })).toBeNull();
});

test("formats the queue age with Arabic-Indic digits", () => {
  const clock = jest.spyOn(Date, "now").mockReturnValue(now);
  try {
    const { rerender } = render(
      React.createElement(MobileV2SupervisorScreen, { ...fixture, locale: "ar-SA", timeZone: "Asia/Riyadh" }),
    );
    expect(screen.getByText("قبل دقيقتين")).toBeTruthy();
    rerender(
      React.createElement(MobileV2SupervisorScreen, {
        ...fixture,
        locale: "ar-SA",
        timeZone: "Asia/Riyadh",
        queue: [{ ...item, atMs: now - 180_000 }],
      }),
    );
    expect(screen.getByText("قبل ٣ دقائق")).toBeTruthy();
  } finally {
    clock.mockRestore();
  }
});

// The queue read builds its detail in English with codes (20261205155500_fieldops_supervisor_decisions_v1.sql).
test.each([
  ["run:1", "Route run awaiting review · pending_review · 2026-12-25", "Route waiting for review · Friday 25 December", "مسار بانتظار المراجعة · الجمعة، ٢٥ ديسمبر"],
  ["run:1", "Route run awaiting review · pending_review", "Route waiting for review", "مسار بانتظار المراجعة"],
  ["incident:1", "collision · severity high · Hit a pole · no injury", "Accident · Severity: High · Hit a pole · no injury", "حادث"],
  ["incident:1", "severity med", "Severity: Medium", "الخطورة: "],
  ["incident:1", "tenant_type_7 · severity low", "Severity: Low", "الخطورة: "],
])("shows the detail of %s %j in the display language", (id, detail, english, arabic) => {
  expect(localizeMobileV2SupervisorDetail({ id, detail }, "en")).toBe(english);
  const shown = localizeMobileV2SupervisorDetail({ id, detail }, "ar-SA");
  expect(shown).toContain(arabic);
  expect(shown).not.toMatch(/severity|awaiting|pending_review|tenant_type|collision/);
});

test.each([
  ["en-SA", "Gate delay · Severity: Medium · Held at gate 4", "Dock inspection · Severity: Low · Waiting for bay"],
  ["ar-SA", "تأخير البوابة · الخطورة: \u2068متوسطة\u2069 · Held at gate 4", "Dock inspection · الخطورة: \u2068منخفضة\u2069 · Waiting for bay"],
  ["ar-AE", "تأخير البوابة · الخطورة: \u2068متوسطة\u2069 · Held at gate 4", "Dock inspection · الخطورة: \u2068منخفضة\u2069 · Waiting for bay"],
] as const)("localizes tenant-configured incident types in supervisor Approvals for %s (#1803)", async (locale, bilingualDetail, legacyDetail) => {
  const policyPayload = {
    version: 1,
    types: [
      {
        id: "gate_delay",
        label: "Gate delay",
        labels: { en: "Gate delay", ar: "تأخير البوابة" },
        icon: "alert",
        severity: "med",
        needs: ["statement"],
      },
      {
        id: "legacy_dock",
        label: "Dock inspection",
        icon: "flag",
        severity: "low",
        needs: ["statement"],
      },
    ],
  };
  const bilingualIncident: MobileV2SupervisorItem = {
    ...item,
    id: "incident:10000000-0000-4000-8000-000000001803",
    detail: "gate_delay · severity med · Held at gate 4",
  };
  const legacyIncident: MobileV2SupervisorItem = {
    ...item,
    id: "incident:10000000-0000-4000-8000-000000001804",
    detail: "legacy_dock · severity low · Waiting for bay",
  };
  const unknownIncident: MobileV2SupervisorItem = {
    ...item,
    id: "incident:10000000-0000-4000-8000-000000001805",
    detail: "removed_tenant_type · severity high · Kept statement",
  };

  const apiRpc = jest.fn(async (name: string) => {
    if (name === "resolve_mobile_incident_policy_v1") {
      return { data: [{ value: policyPayload }], error: null };
    }
    return { data: null, error: null };
  });
  const rpc = jest.fn(async (name: string) => {
    if (name === "resolve_fieldops_supervisor_queue_v1") {
      return {
        data: {
          supervisor_name: "Fixture supervisor",
          queue: [bilingualIncident, legacyIncident, unknownIncident],
          active_id: bilingualIncident.id,
          can_decide: true,
        },
        error: null,
      };
    }
    return { data: null, error: null };
  });
  const supabase = { rpc, schema: () => ({ rpc: apiRpc }) } as unknown as MobileV2RpcContext["supabase"];
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(
      QueryClientProvider,
      { client: queryClient },
      React.createElement(MobileV2RpcProvider, { value: { supabase, activeRole: "supervisor" } }, children),
    );

  const { result, unmount } = renderHook(
    () => ({
      incidentTypes: useFieldopsIncidentTypesRpc({ fallback: [] }),
      supervisorQueue: useFieldopsSupervisorQueueRpc({ fallback: mapFieldopsSupervisorQueueEnvelope({ queue: [] }) }),
    }),
    { wrapper },
  );
  await waitFor(() => {
    expect(result.current.incidentTypes.isSuccess).toBe(true);
    expect(result.current.supervisorQueue.isSuccess).toBe(true);
  });

  const incidentTypes = result.current.incidentTypes.data!;
  const queueData = result.current.supervisorQueue.data!;
  unmount();
  queryClient.clear();

  const baseProps: MobileV2SupervisorScreenProps = {
    ...fixture,
    locale,
    queue: queueData.queue,
    activeId: bilingualIncident.id,
    incidentTypes,
  };
  const { rerender } = render(React.createElement(MobileV2SupervisorScreen, baseProps));
  expect(screen.getByText(bilingualDetail)).toBeTruthy();
  expect(screen.queryByText(/gate_delay/)).toBeNull();

  rerender(React.createElement(MobileV2SupervisorScreen, { ...baseProps, activeId: legacyIncident.id }));
  expect(screen.getByText(legacyDetail)).toBeTruthy();
  expect(screen.queryByText(/legacy_dock/)).toBeNull();

  rerender(React.createElement(MobileV2SupervisorScreen, { ...baseProps, activeId: unknownIncident.id }));
  expect(screen.queryByText(/removed_tenant_type/)).toBeNull();
  expect(screen.getByText(/Kept statement/)).toBeTruthy();

  // Direct helper check with flat label_ar policy row.
  const flatTypes = parseMobileV2IncidentTypeList([
    { id: "dock_blocked", label: "Dock blocked", label_ar: "رصيف التحميل مغلق", icon: "truck", severity: "med", needs: [] },
  ]);
  const flatShown = localizeMobileV2SupervisorDetail(
    { id: "incident:9", detail: "dock_blocked · severity med · Gate B" },
    locale,
    flatTypes,
  );
  expect(flatShown).toContain(locale.startsWith("ar") ? "رصيف التحميل مغلق" : "Dock blocked");
});
