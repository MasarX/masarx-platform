/** @jest-environment jsdom */

import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import {
  MobileV2RpcProvider,
  normalizeMobileV2Role,
  parseMobileV2ActiveRoleEnvelope,
  useFieldopsHoldRpc,
  useFieldopsLookupRpc,
  useFieldopsSetActiveRoleMutation,
  useFieldopsSortationRpc,
  type MobileV2Role,
  type MobileV2RpcContext,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";

describe("Mobile V2 active-role envelope", () => {
  test("normalizes supported role keys and rejects unknown values", () => {
    expect(normalizeMobileV2Role(" Driver ")).toBe("driver");
    expect(normalizeMobileV2Role("loader")).toBe("loader");
    expect(normalizeMobileV2Role("cashier")).toBeNull();
    expect(normalizeMobileV2Role(null)).toBeNull();
  });

  test("uses backend assigned roles instead of exposing sample roles", () => {
    const envelope = parseMobileV2ActiveRoleEnvelope(
      {
        active_role: "driver",
        assigned_roles: ["driver", "driver", "cashier"],
        organization_id: "08d59e17-82ae-47c4-b54a-4a6b86213dc4",
        switched_at: "2026-05-27T07:00:00.000Z",
      },
      "loader",
    );

    expect(envelope.activeRole).toBe("driver");
    expect(envelope.assignedRoles).toEqual(["driver"]);
    expect(envelope.organizationId).toBe("08d59e17-82ae-47c4-b54a-4a6b86213dc4");
    expect(envelope.switchedAt).toBe("2026-05-27T07:00:00.000Z");
  });

  test("falls back to the first assigned role when backend active_role is unavailable", () => {
    const envelope = parseMobileV2ActiveRoleEnvelope(
      {
        assigned_roles: ["rider", "driver"],
      },
      "loader",
    );

    expect(envelope.activeRole).toBe("rider");
    expect(envelope.assignedRoles).toEqual(["rider", "driver"]);
  });
});

test("a FieldOps role switch stops showing the prior role's hold, lookup and sortation data", async () => {
  const roles: MobileV2Role[] = ["loader", "driver"];
  const holdOptions = { fallback: [] };
  const lookupOptions = { query: "same search", fallback: { records: [], recent: [] } };
  const sortationOptions = {
    fallback: { bays: [], recent: [], inductedThisSession: 0, throughputPerHour: 0, minutesElapsed: 0 },
  };
  const rpc = jest.fn(async (name: string, params: { p_role_key?: string; p_active_role?: string }) => {
    if (name === "auth_set_active_role_v1") {
      return { data: { active_role: params.p_role_key, assigned_roles: roles }, error: null };
    }
    if (name === "resolve_fieldops_hold_v1") {
      return {
        data: [{ id: `hold-${params.p_active_role}`, parcel: "WB-1", reason: "damage", note: "", atMs: 1000 }],
        error: null,
      };
    }
    if (name === "resolve_fieldops_lookup_v1") {
      return { data: { records: [{ id: params.p_active_role }], recent: [] }, error: null };
    }
    if (name === "resolve_fieldops_sortation_v1") {
      return {
        data: {
          bays: params.p_active_role === "loader" ? [{ id: "loader-bay" }] : [],
          recent: [], inducted: 0, throughput_per_hour: 0, minutes_elapsed: 0,
        },
        error: null,
      };
    }
    throw new Error(`Unexpected RPC ${name}`);
  });
  const supabase = { rpc, schema: () => ({ rpc }) } as unknown as MobileV2RpcContext["supabase"];
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  let activeRole: MobileV2Role = "loader";
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(QueryClientProvider, { client: queryClient },
      React.createElement(MobileV2RpcProvider, { value: { supabase, activeRole }, children }));
  const { result, rerender } = renderHook(() => ({
    hold: useFieldopsHoldRpc(holdOptions),
    lookup: useFieldopsLookupRpc(lookupOptions),
    sortation: useFieldopsSortationRpc(sortationOptions),
    switchRole: useFieldopsSetActiveRoleMutation(),
  }), { wrapper });

  await waitFor(() => {
    expect(result.current.hold.data?.map((item) => item.id)).toEqual(["hold-loader"]);
    expect(result.current.lookup.data?.records).toEqual([{ id: "loader" }]);
    expect(result.current.sortation.data?.bays).toEqual([{ id: "loader-bay" }]);
  });

  await act(async () => {
    const selection = await result.current.switchRole.mutateAsync("driver");
    activeRole = selection.activeRole;
    rerender();
  });
  expect(result.current.hold.data?.map((item) => item.id)).not.toEqual(["hold-loader"]);
  expect(result.current.lookup.data?.records).not.toEqual([{ id: "loader" }]);
  expect(result.current.sortation.data?.bays).not.toEqual([{ id: "loader-bay" }]);

  await waitFor(() => {
    expect(result.current.hold.data?.map((item) => item.id)).toEqual(["hold-driver"]);
    expect(result.current.lookup.data?.records).toEqual([{ id: "driver" }]);
    expect(result.current.sortation.data?.bays).toEqual([]);
  });
  expect(rpc).toHaveBeenCalledWith("resolve_fieldops_hold_v1", expect.objectContaining({
    p_active_role: "driver",
  }));
  expect(rpc).toHaveBeenCalledWith("resolve_fieldops_lookup_v1", expect.objectContaining({
    p_active_role: "driver", p_query: "same search",
  }));
  expect(rpc).toHaveBeenCalledWith("resolve_fieldops_sortation_v1", expect.objectContaining({
    p_active_role: "driver",
  }));
});
