/** @jest-environment jsdom */

import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import {
  buildMobileV2QueryClientOptions,
  fieldopsRouteQuery,
  MobileV2RpcProvider,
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
