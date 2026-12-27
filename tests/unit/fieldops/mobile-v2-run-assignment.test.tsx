/** @jest-environment jsdom */
// The driver accepts or declines a route dispatch gave them.
import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import {
  MobileV2RpcProvider,
  parseMobileV2RouteManifestSummary,
  type MobileV2RpcContext,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import type { MobileV2RouteAssignmentAnswer } from "../../../apps/fieldops/src/mobile-v2-route-screen";
import { MobileV2RunAssignmentCard } from "../../../apps/fieldops/src/mobile-v2-run-assignment";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => ({
  ...jest.requireActual("react-native-web"),
  BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
}));
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock("../../../apps/fieldops/src/mobile-reduced-motion", () => ({ useReducedMotion: () => true }));

const RUN = "00000000-0000-4000-8000-000000000001";
const DRIVER = "00000000-0000-4000-8000-000000000002";

type Input = { readonly route_run_id: string; readonly response_status: string; readonly refusal_reason?: string; readonly idempotency_key: string };
type Reply = { readonly data: unknown; readonly error: { readonly code?: string; readonly message: string } | null };

function renderCard(options: {
  readonly status: MobileV2RouteAssignmentAnswer["status"];
  readonly locale?: string;
  readonly reply?: (input: Input) => Reply;
}) {
  const sent: Input[] = [];
  const rpc = jest.fn(async (_name: string, params: { readonly p_input: Input }): Promise<Reply> => {
    sent.push(params.p_input);
    return options.reply?.(params.p_input)
      ?? { data: [{ route_run_id: params.p_input.route_run_id, assignment_status: params.p_input.response_status }], error: null };
  });
  const schema = jest.fn(() => ({ rpc }));
  const onToast = jest.fn();
  const client = new QueryClient();
  const invalidate = jest.spyOn(client, "invalidateQueries");
  render(
    <QueryClientProvider client={client}>
      <MobileV2RpcProvider value={{ supabase: { schema, rpc }, activeRole: "driver" } as unknown as MobileV2RpcContext}>
        <MobileV2RunAssignmentCard
          theme={MOBILE_V2_THEMES.hivis}
          locale={options.locale ?? "en"}
          assignment={{ routeRunId: RUN, status: options.status }}
          onToast={onToast}
        />
      </MobileV2RpcProvider>
    </QueryClientProvider>,
  );
  return { sent, rpc, schema, onToast, invalidate };
}

test("accepting a new route acknowledges it first, then reads the route again", async () => {
  const { sent, rpc, schema, onToast, invalidate } = renderCard({ status: "assigned" });
  fireEvent.click(screen.getByRole("button", { name: "Accept route" }));
  await waitFor(() => expect(onToast).toHaveBeenCalledWith("Route accepted", "success"));
  expect(schema).toHaveBeenCalledWith("api");
  expect(rpc.mock.calls.map(([name]) => name)).toEqual(["respond_route_run_assignment_v1", "respond_route_run_assignment_v1"]);
  expect(sent.map((input) => [input.route_run_id, input.response_status])).toEqual([[RUN, "acknowledged"], [RUN, "accepted"]]);
  expect(new Set(sent.map((input) => input.idempotency_key)).size).toBe(2);
  expect(invalidate).toHaveBeenCalled();
});

test("an acknowledged route is only accepted", async () => {
  const { sent, onToast } = renderCard({ status: "acknowledged" });
  fireEvent.click(screen.getByRole("button", { name: "Accept route" }));
  await waitFor(() => expect(onToast).toHaveBeenCalled());
  expect(sent.map((input) => input.response_status)).toEqual(["accepted"]);
});

test("declining needs a reason and sends it, in Arabic", async () => {
  const { sent, onToast } = renderCard({ status: "assigned", locale: "ar-SA" });
  expect(document.body.textContent).not.toMatch(/[A-Za-z]{2,}/);
  fireEvent.click(screen.getByRole("button", { name: "الاعتذار عن المسار" }));
  const confirm = () => screen.getAllByRole("button", { name: "الاعتذار عن المسار" }).at(-1)!;
  fireEvent.click(confirm());
  expect(sent).toEqual([]);
  fireEvent.change(screen.getByLabelText("لماذا لا تستطيع تنفيذه؟"), { target: { value: " عطل في المركبة " } });
  fireEvent.click(confirm());
  await waitFor(() => expect(onToast).toHaveBeenCalledWith("اعتذرت عن هذا المسار", "success"));
  expect(sent).toEqual([expect.objectContaining({ response_status: "refused", refusal_reason: "عطل في المركبة" })]);
});

test("a refusal by the server is shown and never read as accepted", async () => {
  const { sent, onToast } = renderCard({
    status: "assigned",
    reply: () => ({ data: null, error: { code: "42501", message: "requires assignment ownership" } }),
  });
  fireEvent.click(screen.getByRole("button", { name: "Accept route" }));
  await waitFor(() => expect(onToast).toHaveBeenCalledWith("This route is no longer assigned to you. Contact dispatch.", "danger"));
  expect(sent).toHaveLength(1);
});

test("a declined route shows its state and no buttons", () => {
  renderCard({ status: "refused" });
  expect(screen.getByText("You declined this route")).toBeTruthy();
  expect(screen.queryAllByRole("button")).toEqual([]);
});

test.each([
  ["assigned", {}, "assigned"],
  ["refused", {}, "refused"],
  ["accepted", {}, undefined],
  ["assigned", { route_departure: { confirmed_at: "2026-12-25T08:00:00Z" } }, undefined],
  ["assigned", { route_run_status: "completed" }, undefined],
  ["assigned", { route_assignment: { assignment_status: "assigned", assignment_mode: "partner" } }, undefined],
])("a %s assignment with %j can be answered as %s", (status, extra, expected) => {
  const summary = parseMobileV2RouteManifestSummary({
    route_run_id: RUN,
    route_run_status: "planned",
    route_assignment: { assignment_status: status, driver_user_id: DRIVER },
    ...extra,
  }, null);
  expect(summary?.assignmentAnswer?.status).toBe(expected);
});
