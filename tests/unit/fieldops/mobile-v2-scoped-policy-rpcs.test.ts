/** @jest-environment jsdom */

import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import {
  MobileV2RpcProvider,
  type MobileV2RpcContext,
  useFieldopsIncidentTypesRpc,
  useFieldopsPolicy,
  useFieldopsTenantCurrency,
  useFieldopsTenantTimeZone,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";

const policyContext = { organization_id: "fixture-tenant" };

function policyClient(value: unknown) {
  const rpc = jest.fn().mockResolvedValue({ data: [{ value }], error: null });
  const schema = jest.fn(() => ({ rpc }));
  const supabase = { rpc, schema } as unknown as MobileV2RpcContext["supabase"];
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(
      QueryClientProvider,
      { client: queryClient },
      React.createElement(
        MobileV2RpcProvider,
        { value: { supabase, activeRole: "driver", policyContext }, children },
      ),
    );
  return { rpc, schema, wrapper };
}

test.each([
  ["map_policy", "resolve_map_policy"],
  ["scan_policy", "resolve_scan_policy"],
  ["mobile_pod_policy", "resolve_mobile_pod_policy_v1"],
  ["mobile_loader_policy", "resolve_mobile_loader_policy_v1"],
  ["pickup_policy", "resolve_pickup_policy"],
  ["mobile_damage_severity_policy", "resolve_mobile_damage_severity_policy_v1"],
  ["delivery_slot_policy", "resolve_delivery_slot_policy_v1"],
] as const)("%s reads its scoped API RPC", async (category, resolver) => {
  const value = { version: 3 };
  const { rpc, schema, wrapper } = policyClient(value);
  const { result } = renderHook(
    () => useFieldopsPolicy({ category, parse: (raw) => raw, fallback: null }),
    { wrapper },
  );

  await waitFor(() => expect(result.current.data).toEqual(value));
  expect(schema).toHaveBeenCalledWith("api");
  expect(rpc.mock.calls).toEqual([[resolver, { p_context: policyContext }]]);
});

describe("the organization's configured timezone", () => {
  test.each([
    [{ iana: "Europe/London" }, "Europe/London"],
    [{ iana: " America/New_York " }, "America/New_York"],
    [{ iana: "Not/AZone" }, null],
    [{}, null],
  ])("%j reads as %s", async (value, expected) => {
    const { rpc, schema, wrapper } = policyClient(value);
    const { result } = renderHook(() => useFieldopsTenantTimeZone({ enabled: true }), { wrapper });
    await waitFor(() => expect(rpc).toHaveBeenCalled());
    await waitFor(() => expect(result.current).toBe(expected));
    expect(schema).toHaveBeenCalledWith("api");
    expect(rpc.mock.calls).toEqual([["resolve_console_settings_v1", { p_category: "tenant_default_timezone", p_context: {} }]]);
  });
});

test("incident types read and parse the scoped incident policy", async () => {
  const value = { types: [{ id: "collision", label: "Collision", icon: "alert", severity: "high", needs: [] }] };
  const { rpc, schema, wrapper } = policyClient(value);
  const { result } = renderHook(() => useFieldopsIncidentTypesRpc({ fallback: [] }), { wrapper });

  await waitFor(() => expect(result.current.data?.map((type) => type.id)).toEqual(["collision"]));
  expect(schema).toHaveBeenCalledWith("api");
  expect(rpc.mock.calls).toEqual([["resolve_mobile_incident_policy_v1", { p_context: policyContext }]]);
});

describe("the organization's configured currency", () => {
  test.each([
    [{ iso_code: "AED" }, "AED"],
    [{ iso_code: " kwd " }, "KWD"],
    [{ iso_code: "" }, null],
    [{}, null],
    [null, null],
  ])("%j reads as %s", async (value, expected) => {
    const { rpc, schema, wrapper } = policyClient(value);
    const { result } = renderHook(() => useFieldopsTenantCurrency({ enabled: true }), { wrapper });

    await waitFor(() => expect(rpc).toHaveBeenCalled());
    await waitFor(() => expect(result.current).toBe(expected));
    expect(schema).toHaveBeenCalledWith("api");
    // The RPC rejects the policy context's user_id, and binds an empty context to the caller's organization.
    expect(rpc.mock.calls).toEqual([["resolve_console_settings_v1", { p_category: "tenant_currency", p_context: {} }]]);
  });

  test("a refused read gives no currency", async () => {
    const { rpc, wrapper } = policyClient(null);
    rpc.mockResolvedValue({ data: null, error: { code: "42501", message: "Console settings read denied" } });
    const { result } = renderHook(() => useFieldopsTenantCurrency({ enabled: true }), { wrapper });
    await waitFor(() => expect(rpc).toHaveBeenCalled());
    await act(async () => { await rpc.mock.results[0]?.value; });
    expect(result.current).toBeNull();
  });

  test("a screen that does not need it sends no request", () => {
    const { rpc, wrapper } = policyClient({ iso_code: "AED" });
    const { result } = renderHook(() => useFieldopsTenantCurrency({ enabled: false }), { wrapper });
    expect(result.current).toBeNull();
    expect(rpc).not.toHaveBeenCalled();
  });
});
