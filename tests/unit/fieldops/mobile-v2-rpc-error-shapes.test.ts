import { formatMobileV2UserError } from "../../../apps/fieldops/src/mobile-display-error";
import {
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
    expect(isMissingRpcError(makeError("Resolver unavailable", "42883"))).toBe(
      true,
    );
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

  test("detects access denial by code", () => {
    expect(
      isMobileV2RpcAccessDenied(makeError("Permission denied", "42501")),
    ).toBe(true);
    expect(
      isMobileV2RpcAccessDenied(makeError("Permission denied", "P0001")),
    ).toBe(false);
  });

  test("formats the message and preserves diagnostic and redaction fallbacks", () => {
    expect(
      formatMobileV2UserError(
        makeError("This shipment is already closed.", "P0001"),
        fallback,
      ),
    ).toBe("This shipment is already closed.");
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
