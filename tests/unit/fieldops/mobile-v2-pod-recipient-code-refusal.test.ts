// #1757: the proof RPC's wrong recipient OTP refusal gets its own translated
// message with the recovery step, and every other error the translated
// generic one. Synthetic refusals only, copied from the server contract.
import * as fs from "fs";
import * as path from "path";
import type { SupabaseClient } from "@supabase/supabase-js";

import { AR_STRINGS, EN_STRINGS } from "../../../apps/fieldops/src/i18n";
import { resolveMobileV2PodProofRefusal } from "../../../apps/fieldops/src/mobile-v2-pod-handover";
import { callRpcOrEnqueue } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";

const ROOT = path.resolve(__dirname, "../../..");
// Pinned by supabase/tests/pgtap/0zr_fieldops_mobile_v2_write_rpcs_pack.sql:726.
const OTP_MISMATCH = "submit_fieldops_proof_v1: otp POD proof did not match backend OTP";

type RpcError = { message: string; code?: string; details?: string };

function supabaseReturning(error: RpcError) {
  const client = { schema: () => ({ rpc: async () => ({ data: null, error }) }) };
  return client as unknown as SupabaseClient;
}

// Every other refusal submit_fieldops_proof_v1 raises that is not a
// handover or signature refusal (20261203151455_bind_fieldops_proof_replay.sql).
const unmappedRefusals: ReadonlyArray<RpcError> = [
  { code: "42501", message: "submit_fieldops_proof_v1 requires authenticated user" },
  { code: "42501", message: "submit_fieldops_proof_v1: stop 00000000-0000-4000-8000-000000001757 is not assigned to current Mobile V2 driver" },
  { code: "22023", message: "submit_fieldops_proof_v1: evidence must be a JSON object" },
  { code: "23503", message: "submit_fieldops_proof_v1: route_stop_execute task required for canonical closeout of stop 00000000-0000-4000-8000-000000001757" },
  { code: "P0001", message: "submit_fieldops_proof_v1: stop is in terminal state done" },
  { code: "23514", message: "submit_fieldops_proof_v1: photo POD proof requires a matching current-stop artifact" },
  { code: "23514", message: "submit_fieldops_proof_v1: scan POD proof requires backend barcode readback codes" },
  { code: "23514", message: "submit_fieldops_proof_v1: scan POD proof contains unexpected parcel barcode" },
  { code: "23514", message: "submit_fieldops_proof_v1: delivered scan proof must include every expected parcel barcode" },
  { code: "23514", message: "submit_fieldops_proof_v1: partial scan proof must include a strict subset of parcel barcodes" },
  { code: "23514", message: "submit_fieldops_proof_v1: scan POD proof did not resolve any shipment boxes" },
  { code: "23514", message: "submit_fieldops_proof_v1: scan_codes must match delivered_box_numbers" },
  { code: "23514", message: "submit_fieldops_proof_v1: scan_codes must match delivered_box_ids" },
];

describe.each([
  ["en", EN_STRINGS.pod],
  ["ar", AR_STRINGS.pod],
])("V2 proof refusals in %s", (_locale, strings) => {
  test("a wrong recipient OTP maps to its own message, from the server and through the RPC client", async () => {
    const expected = { kind: "recipient_code", message: strings.recipientCodeRefused };
    expect(resolveMobileV2PodProofRefusal({ code: "23514", message: OTP_MISMATCH }, strings)).toEqual(expected);
    const thrown = await callRpcOrEnqueue(
      { supabase: supabaseReturning({ code: "23514", message: OTP_MISMATCH }), activeRole: "driver" },
      "submit_fieldops_proof_v1",
      { p_outcome: "delivered" },
    ).catch((reason: unknown) => reason);
    expect(resolveMobileV2PodProofRefusal(thrown, strings)).toEqual(expected);
  });

  test("the OTP text needs its SQLSTATE, and a near miss is not mapped", () => {
    expect(resolveMobileV2PodProofRefusal({ code: "P0001", message: OTP_MISMATCH }, strings)).toBeNull();
    expect(resolveMobileV2PodProofRefusal({ code: "23514", message: `${OTP_MISMATCH} for stop 1` }, strings)).toBeNull();
  });

  test("the already-mapped handover and signature refusals keep their messages", () => {
    expect(resolveMobileV2PodProofRefusal({
      code: "23514",
      message: "Select an available handover mode to complete the delivery",
      details: "fieldops_handover_mode_invalid",
    }, strings)).toEqual({ kind: "handover_mode", message: strings.handoverModeRefused });
    expect(resolveMobileV2PodProofRefusal({ code: "23514", message: "Capture the delivery signature again" }, strings))
      .toEqual({ kind: "signature", message: strings.signatureRefused });
  });

  test.each(unmappedRefusals.map((refusal) => [refusal.message, refusal] as const))(
    "falls back to the generic message for %s",
    (_message, refusal) => {
      expect(resolveMobileV2PodProofRefusal(refusal, strings)).toBeNull();
    },
  );

  test("an unknown error falls back to the generic message", () => {
    expect(resolveMobileV2PodProofRefusal(new Error("Network request failed"), strings)).toBeNull();
    expect(resolveMobileV2PodProofRefusal(undefined, strings)).toBeNull();
  });

  test("the messages are catalog text that never repeats the server text", () => {
    for (const message of [strings.recipientCodeRefused, strings.proofFailed]) {
      expect(message.trim()).not.toBe("");
      expect(message).not.toMatch(/submit_fieldops|backend|POD proof/);
    }
  });
});

test("Arabic has its own text for both messages", () => {
  for (const key of ["recipientCodeRefused", "proofFailed"] as const) {
    expect(AR_STRINGS.pod[key]).not.toBe(EN_STRINGS.pod[key]);
    expect(AR_STRINGS.pod[key]).toMatch(/[\u0600-\u06FF]/);
  }
});

test("the proof screen shows the translated generic message, not an English literal", () => {
  const screen = fs.readFileSync(path.join(ROOT, "apps/fieldops/src/mobile-v2-preview-screen.tsx"), "utf8");
  expect(screen).not.toContain("\"Delivery proof failed\"");
  expect(screen).toContain("refusal?.message ?? strings.pod.proofFailed");
});
