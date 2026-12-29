/** @jest-environment jsdom */

import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import {
  buildMobileV2QueryClientOptions,
  callRpcOrEnqueue,
  fieldopsRouteQuery,
  MobileV2RpcProvider,
  useFieldopsLookupValues,
  useFieldopsPolicy,
  useFieldopsSupervisorQueueRpc,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";

const fallback = {
  rows: [],
  totalStops: 0,
  routeId: null,
  routeRunId: null,
  manifestSummary: null,
  today: { completed: 0, total: 0, next: null },
};

function routeQuery(activeRole: "driver" | "loader" | "rider" | "supervisor") {
  return fieldopsRouteQuery(
    { supabase: null, activeRole },
    { fallback, locale: "en", timeZone: null },
  );
}

test.each([
  ["driver", true],
  ["rider", true],
  ["loader", false],
  ["supervisor", false],
] as const)("route resolver is enabled only for route-capable role %s", (role, enabled) => {
  expect(routeQuery(role).enabled).toBe(enabled);
});

test("the query client keeps mutations active while offline", () => {
  expect(buildMobileV2QueryClientOptions().defaultOptions?.mutations?.networkMode).toBe("always");
});

test.each(["driver", "rider"] as const)("%s never calls the supervisor queue resolver", (activeRole) => {
  const rpc = jest.fn().mockResolvedValue({ data: { queue: [] }, error: null });
  const supabase = { schema: () => ({ rpc }), rpc } as never;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>
      <MobileV2RpcProvider value={{ supabase, activeRole }}>{children}</MobileV2RpcProvider>
    </QueryClientProvider>
  );
  renderHook(() => useFieldopsSupervisorQueueRpc({ fallback: { supervisorName: "", queue: [], activeId: "", canDecide: false } }), { wrapper });
  expect(rpc).not.toHaveBeenCalled();
});

test("supervisor role enables the supervisor queue resolver", async () => {
  const rpc = jest.fn().mockResolvedValue({ data: { queue: [] }, error: null });
  const supabase = { schema: () => ({ rpc }), rpc } as never;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>
      <MobileV2RpcProvider value={{ supabase, activeRole: "supervisor" }}>{children}</MobileV2RpcProvider>
    </QueryClientProvider>
  );
  renderHook(() => useFieldopsSupervisorQueueRpc({ fallback: { supervisorName: "", queue: [], activeId: "", canDecide: false } }), { wrapper });
  await waitFor(() => expect(rpc).toHaveBeenCalled());
});

describe("supervisor and unsettled-role RPC gating", () => {
  test.each([
    { label: "supervisor role", activeRole: "supervisor" as const, activeRoleResolved: true },
    { label: "unsettled initial mount", activeRole: "driver" as const, activeRoleResolved: false },
  ])("blocks lookup values, support policy, and driver inbox for $label", async ({ activeRole, activeRoleResolved }) => {
    const rpc = jest.fn().mockResolvedValue({ data: [], error: null });
    const supabase = { schema: () => ({ rpc }), rpc } as never;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>
        <MobileV2RpcProvider value={{ supabase, activeRole, activeRoleResolved }}>{children}</MobileV2RpcProvider>
      </QueryClientProvider>
    );

    renderHook(
      () => ({
        lookup: useFieldopsLookupValues("delivery_handover_mode", { enabled: true }),
        support: useFieldopsPolicy({
          category: "mobile_support_policy",
          parse: (raw) => raw,
          fallback: [],
          enabled: true,
        }),
      }),
      { wrapper },
    );

    await expect(
      callRpcOrEnqueue({ supabase, activeRole, activeRoleResolved }, "read_fieldops_inbox_v1", {}),
    ).rejects.toMatchObject({ code: "ROLE_DISABLED" });

    expect(rpc).not.toHaveBeenCalled();
  });

  test("allows lookup values, support policy, and driver inbox once driver role is settled", async () => {
    const rpc = jest.fn(async (name: string) => {
      if (name === "list_lookup_values_v1") {
        return { data: [{ value: "recipient", label: "Recipient" }], error: null };
      }
      if (name === "resolve_mobile_support_policy_v1") {
        return { data: [{ value: { topics: [] } }], error: null };
      }
      return { data: { unread_count: 0, items: [] }, error: null };
    });
    const supabase = { schema: () => ({ rpc }), rpc } as never;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>
        <MobileV2RpcProvider value={{ supabase, activeRole: "driver", activeRoleResolved: true }}>
          {children}
        </MobileV2RpcProvider>
      </QueryClientProvider>
    );

    renderHook(
      () => ({
        lookup: useFieldopsLookupValues("delivery_handover_mode", { enabled: true }),
        support: useFieldopsPolicy({
          category: "mobile_support_policy",
          parse: (raw) => raw,
          fallback: null,
        }),
      }),
      { wrapper },
    );

    await callRpcOrEnqueue({ supabase, activeRole: "driver", activeRoleResolved: true }, "read_fieldops_inbox_v1", {});
    await waitFor(() => {
      const called = rpc.mock.calls.map(([name]) => name);
      expect(called).toContain("list_lookup_values_v1");
      expect(called).toContain("resolve_mobile_support_policy_v1");
      expect(called).toContain("read_fieldops_inbox_v1");
    });
  });
});
