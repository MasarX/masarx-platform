import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getStrings } from "../../../apps/fieldops/src/i18n";
import {
  activateCompletionReadbackScope,
  invalidateCompletionReadbacks,
  listIncidentReadbacks,
} from "../../../apps/fieldops/src/mobile-completion-readback-storage";
import { createMemoryKeyValueStore } from "../../../apps/fieldops/src/mobile-memory-store";
import {
  MOBILE_V2_INCIDENT_REPORT_RPC,
  submitMobileV2RouteStopIncident,
} from "../../../apps/fieldops/src/mobile-v2-incident-evidence";
import { formatMobileV2RouteMapLocationError } from "../../../apps/fieldops/src/mobile-v2-route-map-location";
import { formatWalletRequestError } from "../../../apps/fieldops/src/mobile-wallet";
import { formatMobileV2UserError } from "../../../apps/fieldops/src/mobile-display-error";
import {
  callRpcOrEnqueue,
  type MobileV2SupabaseClient,
  isMissingRpcError,
  isMobileV2RpcAccessDenied,
  isRetryableRpcError,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";

const fallback = "Try again.";

function postgrestError(message: string, code: string) {
  return { message, code, details: null, hint: null };
}

function wrappedError(message: string, code: string) {
  return Object.assign(new Error(message), { code, details: null });
}

describe.each([
  ["a plain PostgREST error", postgrestError],
  ["an Error with a PostgREST code", wrappedError],
] as const)("FieldOps RPC helpers with %s", (_shape, makeError) => {
  test("detects missing functions by code and message", () => {
    expect(
      isMissingRpcError(makeError("Resolver unavailable", "PGRST202")),
    ).toBe(true);
    const rpc = "api.ui_route_run_execution_manifest_v1";
    const missing = makeError(
      "function api.ui_route_run_execution_manifest_v1(uuid) does not exist",
      "42883",
    );
    expect(isMissingRpcError(missing, rpc)).toBe(true);
    expect(isMissingRpcError(missing)).toBe(false);
    for (const text of [
      "Resolver unavailable",
      "operator does not exist: uuid = text",
      "function api.lookup_stop(uuid) does not exist",
      "function public.ui_route_run_execution_manifest_v1(uuid) does not exist",
      "mobile_v2_rpc:ui_route_run_execution_manifest_v1 failed — function api.lookup_stop(uuid) does not exist",
    ]) {
      expect(isMissingRpcError(makeError(text, "42883"), rpc)).toBe(false);
    }
    expect(
      isMissingRpcError(
        makeError("Could not find the function in the schema cache", ""),
      ),
    ).toBe(true);
    expect(isMissingRpcError(makeError("Permission denied", "42501"))).toBe(
      false,
    );
  });

  test("classifies retryability using message text and structured SQLSTATE", () => {
    expect(isRetryableRpcError(makeError("403 Forbidden", "PT403"))).toBe(
      false,
    );
    expect(isRetryableRpcError(makeError("Permission denied", "42501"))).toBe(
      false,
    );
    expect(isRetryableRpcError(makeError("Invalid input", "22P02"))).toBe(
      false,
    );
    expect(
      isRetryableRpcError(makeError("503 Service Unavailable", "PT503")),
    ).toBe(true);
  });

  test("structured decisions win over conflicting prose", () => {
    expect(isRetryableRpcError(makeError("Device is offline", "42501"))).toBe(
      false,
    );
    expect(
      isRetryableRpcError(makeError("Network request failed", "23514")),
    ).toBe(false);
    expect(isRetryableRpcError(makeError("mfa_required", "PT403"))).toBe(false);
    expect(
      isRetryableRpcError(makeError("Task already completed", "PT503")),
    ).toBe(true);
    expect(
      isRetryableRpcError(makeError("Task already completed", "PT429")),
    ).toBe(true);
    expect(
      isRetryableRpcError(
        Object.assign(makeError("Task already completed", ""), { status: 503 }),
      ),
    ).toBe(true);
    expect(
      isRetryableRpcError(
        Object.assign(makeError("Device is offline", ""), { status: "403" }),
      ),
    ).toBe(false);
    expect(
      isRetryableRpcError(makeError("Task already completed", "08006")),
    ).toBe(true);
    expect(isRetryableRpcError(makeError("Could not reach stop 403", ""))).toBe(
      true,
    );
    expect(
      isRetryableRpcError(makeError("Could not reach stop 42501", "")),
    ).toBe(true);
    expect(isRetryableRpcError(makeError("HTTP 403 Forbidden", ""))).toBe(
      false,
    );
  });

  test("detects access denial by code", () => {
    expect(
      isMobileV2RpcAccessDenied(makeError("Permission denied", "42501")),
    ).toBe(true);
    expect(
      isMobileV2RpcAccessDenied(makeError("Permission denied", "P0001")),
    ).toBe(false);
  });

  test("uses catalog fallback even for readable prose, diagnostics and redacted text", () => {
    expect(
      formatMobileV2UserError(
        makeError("This shipment is already closed.", "P0001"),
        fallback,
      ),
    ).toBe(fallback);
    expect(
      formatMobileV2UserError(makeError("RPC failed", "P0001"), fallback),
    ).toBe(fallback);
    expect(
      formatMobileV2UserError(
        makeError("[REDACTED: message withheld]", "P0001"),
        fallback,
      ),
    ).toBe(fallback);
  });
});

test("retries the transport error shape returned when PostgREST fetch fails", () => {
  expect(
    isRetryableRpcError({
      message: "TypeError: Network request failed",
      code: "",
      details: "TypeError: Network request failed",
      hint: "",
    }),
  ).toBe(true);
});

test.each([null, undefined])(
  "handles %p without a message or a code",
  (error) => {
    expect(isMissingRpcError(error)).toBe(false);
    expect(isRetryableRpcError(error)).toBe(false);
    expect(isMobileV2RpcAccessDenied(error)).toBe(false);
    expect(formatMobileV2UserError(error, fallback)).toBe(fallback);
  },
);

test("preserves the helpers' string behavior", () => {
  expect(isMissingRpcError("PGRST202")).toBe(true);
  expect(isRetryableRpcError("403 Forbidden")).toBe(false);
  expect(isMobileV2RpcAccessDenied("42501")).toBe(false);
  expect(
    formatMobileV2UserError("This shipment is already closed.", fallback),
  ).toBe(fallback);
});

describe.each(["en", "ar"] as const)("FieldOps catalog errors in %s", (locale) => {
  const strings = getStrings(locale);
  const denied = strings.routeReadAccess.title;
  test("denials and unknown failures never display server identifiers or prose", () => {
    expect(denied).toBe(locale === "ar" ? "الوصول مرفوض" : "Access denied");
    const cases = [
      ["route_stop_incident_forbidden", strings.incident.submitFailed],
      ["register_mobile_artifact_v1 organization mismatch", strings.pod.registerFailed],
      ["issue_mobile_attestation_challenge_v1 requires tenant scope", strings.rpcErrors.attestationFailed],
    ] as const;
    for (const [message, copy] of cases) {
      for (const makeError of [postgrestError, wrappedError]) {
        expect(formatMobileV2UserError(makeError(message, "42501"), copy, denied)).toBe(denied);
      }
    }
    expect(
      formatMobileV2UserError(postgrestError("route_stop_incident_forbidden", ""), fallback, denied),
    ).toBe(denied);
    const unknown = postgrestError(
      "issue_mobile_attestation_challenge_v1 could not resolve organization_id",
      "P0001",
    );
    for (const copy of [
      strings.rpcErrors.attestationFailed,
      strings.incident.submitFailed,
      strings.pod.captureFailed,
      strings.rpcErrors.cleaningEvidenceFailed,
      strings.rpcErrors.documentFailed,
      strings.rpcErrors.istimaraFailed,
      strings.rpcErrors.vehiclePhotoFailed,
      strings.cleaningScreen.cameraCaptureFailed,
      strings.kycDocsScreen.cameraCaptureFailedError,
      strings.kycVehicleScreen.cameraCaptureFailedError,
      strings.kycVehiclePhotosScreen.cameraCaptureFailedError,
    ]) {
      expect(copy).toMatch(locale === "ar" ? /[ا-ي]/ : /[a-z]/i);
      expect(formatMobileV2UserError(unknown, copy, denied)).toBe(copy);
      expect(
        formatMobileV2UserError(wrappedError("Unexpected shipment 12345", "P0001"), copy, denied),
      ).toBe(copy);
    }
    expect(formatMobileV2RouteMapLocationError(unknown, strings)).toBe(
      strings.routeMap.unableToSaveLocation,
    );
  });

  test("a plain wallet scope refusal leaves the withdrawal unconfirmed", () => {
    const scopeChanged = postgrestError("driver_wallet_scope_changed", "42501");
    expect(formatWalletRequestError(scopeChanged, strings.wallet)).toBe(strings.wallet.outcomeUnknown);
    expect(formatWalletRequestError(new Error(scopeChanged.message), strings.wallet)).toBe(
      strings.wallet.sessionChanged,
    );
    expect(formatWalletRequestError(new Error("wallet-invalid-amount"), strings.wallet)).toBe(
      strings.wallet.invalidAmount,
    );
  });
});

function clientReturning(error: ReturnType<typeof postgrestError>, status: number) {
  const rpc = jest.fn(async () => ({
    data: null,
    error,
    status,
    count: null,
    statusText: "",
  }));
  return { schema: () => ({ rpc }) } as unknown as MobileV2SupabaseClient;
}

test("callRpc preserves the HTTP status when wrapping a plain error", async () => {
  const enqueue = jest.fn();
  const supabase = clientReturning(postgrestError("Task already completed", ""), 503);
  await expect(
    callRpcOrEnqueue(
      { supabase, activeRole: "driver", outbox: { enqueue } },
      "submit_fieldops_proof_v1",
      {},
    ),
  ).rejects.toMatchObject({ status: 503 });
  expect(enqueue).toHaveBeenCalledTimes(1);
});

describe("direct incident submission", () => {
  const scope = { actor: "driver", scope: "tenant" };
  const sourceTaskId = "10000000-0000-4000-8000-000000000001";
  afterEach(async () => {
    await invalidateCompletionReadbacks();
  });

  test.each([
    { code: "42501", message: "Device is offline", status: 403, queued: false },
    { code: "PT403", message: "mfa_required", status: 403, queued: false },
    { code: "", message: "Task already completed", status: 503, queued: true },
    {
      code: "PT429",
      message: "Task already completed",
      status: 429,
      queued: true,
    },
  ])(
    "$code / $status keeps a pending receipt only when queued",
    async ({ code, message, status, queued }) => {
      activateCompletionReadbackScope(scope.actor, scope.scope);
      const cacheStore = createMemoryKeyValueStore();
      const enqueue = jest.fn(async () => undefined);
      const error = postgrestError(message, code);
      const queueId = "incident-retry";
      const submission = submitMobileV2RouteStopIncident({
        supabase: clientReturning(error, status),
        cacheStore,
        outbox: { enqueue },
        online: true,
        scope,
        sourceTaskId,
        queueId,
        routeStopId: "20000000-0000-4000-8000-000000000002",
        incidentType: "incident",
        summary: "Access blocked",
        artifactIds: ["30000000-0000-4000-8000-000000000003"],
        readScope: async () => scope,
      });
      if (queued) {
        await expect(submission).resolves.toEqual({
          status: "queued",
          queueId,
        });
        expect(enqueue).toHaveBeenCalledTimes(1);
        expect(enqueue).toHaveBeenCalledWith(
          expect.objectContaining({
            id: queueId,
            rpc: MOBILE_V2_INCIDENT_REPORT_RPC,
          }),
        );
      } else {
        await expect(submission).rejects.toBe(error);
        expect(enqueue).not.toHaveBeenCalled();
      }
      const receipts = await listIncidentReadbacks(cacheStore, scope.actor, scope.scope, sourceTaskId);
      expect(receipts.map((row) => row.queueId)).toEqual(queued ? [queueId] : []);
    },
  );
});

test("registration, camera and incident screens keep backend diagnostics outside display copy", () => {
  const source = (file: string) => readFileSync(resolve(__dirname, "../../../apps/fieldops", file), "utf8");
  for (const screen of ["preview", "pod", "cleaning", "kyc-docs", "kyc-vehicle", "kyc-vehicle-photos"]) {
    const body = source("src/mobile-v2-" + screen + "-screen.tsx");
    expect(body).toContain("formatMobileV2UserError(");
    expect(body).not.toMatch(/redactDisplayErrorText|readRpcErrorFields|\b(?:err|error)\.message/);
  }
  const shell = source("App.tsx");
  expect(
    shell.match(/formatMobileV2UserError\(error, strings\.rpcErrors\.attestationFailed/g),
  ).toHaveLength(2);
  expect(shell).toContain("setFeedback(formatWalletRequestError(error, strings))");
  expect(shell).not.toMatch(/\{formatUnknownError\(|redactDisplayErrorText\(item\.last_error/);
  const signup = source("src/mobile-v2-driver-signup-flow.tsx");
  expect(signup).toContain("setErrorMessage(copy.submitFailed)");
  expect(signup).toContain("setErrorMessage(copy.statusFailed)");
});
