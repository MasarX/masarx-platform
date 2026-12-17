/** @jest-environment jsdom */
import { hashKey } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { MobileV2RpcContext } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { arabic, english, scanPolicyRecovery } from "./mobile-v2-scan-policy-guard";

describe.each([english, arabic])("scan policy guard in $language", scanPolicyRecovery);

test.each([
  ["role", { activeRole: "rider" }],
  ["context", { policyContext: { organization_id: "fixture-tenant-b" } }],
] as const)("Retry resets on a %s change and ignores a late result", async (_scope, nextScope) => {
  const { fieldopsPolicyScope } = require("../../../apps/fieldops/src/mobile-v2-rpc-hooks") as typeof import("../../../apps/fieldops/src/mobile-v2-rpc-hooks");
  const { useMobileV2ScanPolicyControls } = require("../../../apps/fieldops/src/mobile-v2-scan-policy-feedback") as
    typeof import("../../../apps/fieldops/src/mobile-v2-scan-policy-feedback");
  const initialScope: MobileV2RpcContext = {
    supabase: null,
    activeRole: "driver",
    policyContext: { organization_id: "fixture-tenant-a" },
  };
  let finish: (result: { isError: boolean }) => void = () => { throw new Error("No retry request"); };
  const oldRefetch = jest.fn()
    .mockResolvedValueOnce({ isError: true })
    .mockImplementationOnce(() => new Promise<{ isError: boolean }>((resolve) => { finish = resolve; }));
  const newRefetch = jest.fn().mockResolvedValue({ isError: true });
  const { result, rerender } = renderHook(
    ({ scope, query }) => useMobileV2ScanPolicyControls(query, "android", true, hashKey(fieldopsPolicyScope(scope))),
    { initialProps: { scope: initialScope, query: { data: undefined, isError: true, isPaused: false, refetch: oldRefetch } } },
  );

  await act(async () => { result.current.notice?.onRetry(); });
  expect(result.current.notice?.status).toBe("retry_failed");
  act(() => { result.current.notice?.onRetry(); });
  expect(result.current.notice?.status).toBe("retrying");

  rerender({
    scope: { ...initialScope, ...nextScope },
    query: { data: undefined, isError: false, isPaused: false, refetch: newRefetch },
  });
  expect(result.current.notice?.status).toBe("pending");
  expect(result.current.notice?.retrying).toBe(false);

  await act(async () => { result.current.notice?.onRetry(); });
  expect(newRefetch).toHaveBeenCalledTimes(1);
  expect(result.current.notice?.status).toBe("retry_failed");

  await act(async () => finish({ isError: false }));
  expect(result.current.notice?.status).toBe("retry_failed");
});
