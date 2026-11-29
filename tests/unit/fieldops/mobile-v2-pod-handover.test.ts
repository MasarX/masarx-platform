// #984: V2 delivery handover mode and signature proof. Covers the lookup
// read, the shared signature rule, the completion payload, the refusal
// mapping and its no-retry handling. Synthetic ids and labels only.
import * as fs from "fs";
import * as path from "path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createOutbox } from "@masarx/mobile-core";

import { AR_STRINGS, EN_STRINGS } from "../../../apps/fieldops/src/i18n";
import { createMemoryOutboxStore } from "../../../apps/fieldops/src/mobile-memory-store";
import { buildMobileV2PodCloseoutEvidence } from "../../../apps/fieldops/src/mobile-v2-pod-closeout-evidence";
import {
  MOBILE_V2_HANDOVER_MODE_CATEGORY,
  resolveMobileV2HandoverMode,
  resolveMobileV2PodProofRefusal,
  resolveMobileV2PodSteps,
} from "../../../apps/fieldops/src/mobile-v2-pod-handover";
import {
  callRpcOrEnqueue,
  drainMobileV2Outbox,
  isRetryableRpcError,
  readMobileV2LookupValues,
  type MobileV2LookupValue,
  type MobileV2RpcContext,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";

const ROOT = path.resolve(__dirname, "../../..");
const SIGNATURE_ID = "00000000-0000-4000-8000-000000000984";
const PHOTO_ID = "00000000-0000-4000-8000-000000000985";

const modes: ReadonlyArray<MobileV2LookupValue> = [
  { value: "named_recipient", label: "Named recipient", isDefault: true, metadata: { requires_signature: false } },
  { value: "front_desk", label: "Front desk", metadata: { requires_signature: true } },
];

type RpcError = { message: string; code?: string; details?: string };

function supabaseReturning(result: { data: unknown; error: RpcError | null }) {
  const calls: Array<{ schema: string; name: string; params: unknown }> = [];
  const client = {
    schema: (schema: string) => ({
      rpc: async (name: string, params: unknown) => {
        calls.push({ schema, name, params });
        return result;
      },
    }),
  };
  return { supabase: client as unknown as SupabaseClient, calls };
}

const handoverRefusal: RpcError = {
  code: "23514",
  message: "Select an available handover mode to complete the delivery",
  details: "fieldops_handover_mode_invalid",
};
const signatureRefusal: RpcError = { code: "23514", message: "Capture the delivery signature again" };

describe("V2 handover mode list", () => {
  test("reads delivery_handover_mode through api.list_lookup_values_v1 with its metadata", async () => {
    const { supabase, calls } = supabaseReturning({
      data: [
        { value: "named_recipient", label: "Named recipient", is_default: true, metadata: { requires_signature: false } },
        { value: "front_desk", label: "Front desk", description: "Desk staff", is_default: false, metadata: { requires_signature: true } },
        { value: "", label: "blank" },
      ],
      error: null,
    });
    await expect(readMobileV2LookupValues(supabase, MOBILE_V2_HANDOVER_MODE_CATEGORY)).resolves.toEqual([
      { value: "named_recipient", label: "Named recipient", isDefault: true, metadata: { requires_signature: false } },
      { value: "front_desk", label: "Front desk", description: "Desk staff", metadata: { requires_signature: true } },
    ]);
    expect(calls).toEqual([{ schema: "api", name: "list_lookup_values_v1", params: { p_category: "delivery_handover_mode" } }]);
  });

  test("the server reader returns only active, effective rows", () => {
    const sql = fs.readFileSync(
      path.join(ROOT, "supabase/migrations/20260909115000_lookup_registry_policy_capability_v1.sql"),
      "utf8",
    );
    expect(sql).toContain("AND lv.status = 'active'");
    expect(sql).toContain("AND (lv.effective_from IS NULL OR lv.effective_from <= now())");
    expect(sql).toContain("AND (lv.effective_until IS NULL OR lv.effective_until > now())");
  });

  test("keeps a still-listed pick, else falls back to the lookup default", () => {
    expect(resolveMobileV2HandoverMode(modes, "front_desk")).toBe("front_desk");
    expect(resolveMobileV2HandoverMode(modes, "withdrawn_mode")).toBe("named_recipient");
    expect(resolveMobileV2HandoverMode(modes, null)).toBe("named_recipient");
    expect(resolveMobileV2HandoverMode([modes[1]], null)).toBeNull();
  });
});

describe("V2 handover steps and payload", () => {
  test("a signature-required mode adds the signature step; a mode without one keeps the policy steps", () => {
    expect(resolveMobileV2PodSteps({ methods: ["photo"], handoverMode: "front_desk", handoverModes: modes }))
      .toEqual(["photo", "sig"]);
    expect(resolveMobileV2PodSteps({ methods: ["photo"], handoverMode: "named_recipient", handoverModes: modes }))
      .toEqual(["photo"]);
    expect(resolveMobileV2PodSteps({ methods: ["photo", "sig"], handoverMode: "named_recipient", handoverModes: modes }))
      .toEqual(["photo", "sig"]);
    expect(resolveMobileV2PodSteps({ methods: ["photo"], handoverMode: null, handoverModes: modes })).toEqual(["photo"]);
  });

  test("the completion carries the mode and signature artifact id at the top level and under pod", () => {
    const evidence = buildMobileV2PodCloseoutEvidence({
      methods: ["photo", "sig"],
      capturedAt: "2026-01-01T00:00:00.000Z",
      artifactIds: [PHOTO_ID, SIGNATURE_ID],
      handoverMode: " Front_Desk ",
      signatureArtifactId: SIGNATURE_ID,
    });
    expect(evidence).toMatchObject({
      pod_methods: "photo+sig",
      handover_mode: "front_desk",
      signature_artifact_id: SIGNATURE_ID,
      pod: { artifact_ids: [PHOTO_ID, SIGNATURE_ID], handover_mode: "front_desk", signature_artifact_id: SIGNATURE_ID },
    });
  });

  test("a mode that needs no signature sends the mode and no signature id", () => {
    const evidence = buildMobileV2PodCloseoutEvidence({
      methods: ["photo"],
      capturedAt: "2026-01-01T00:00:00.000Z",
      handoverMode: "named_recipient",
      signatureArtifactId: null,
    });
    expect(evidence).toMatchObject({ handover_mode: "named_recipient", pod: { handover_mode: "named_recipient" } });
    expect(evidence).not.toHaveProperty("signature_artifact_id");
    expect(evidence.pod).not.toHaveProperty("signature_artifact_id");
  });
});

describe("V2 handover refusals", () => {
  test.each([
    ["en", EN_STRINGS.pod],
    ["ar", AR_STRINGS.pod],
  ])("maps the handover and signature refusals to %s text with the recovery step", (_locale, strings) => {
    expect(resolveMobileV2PodProofRefusal(handoverRefusal, strings))
      .toEqual({ kind: "handover_mode", message: strings.handoverModeRefused });
    expect(resolveMobileV2PodProofRefusal(signatureRefusal, strings))
      .toEqual({ kind: "signature", message: strings.signatureRefused });
    expect(resolveMobileV2PodProofRefusal({ code: "23514", message: "delivery handover mode front_desk requires signature_artifact_id" }, strings))
      .toEqual({ kind: "signature", message: strings.signatureRefused });
    expect(resolveMobileV2PodProofRefusal({ code: "42501", message: "denied" }, strings)).toBeNull();
    expect(resolveMobileV2PodProofRefusal(new Error("Network request failed"), strings)).toBeNull();
  });

  test("a refusal from the proof RPC keeps its code and details and is never queued", async () => {
    const { supabase } = supabaseReturning({ data: null, error: handoverRefusal });
    const enqueue = jest.fn();
    const ctx: MobileV2RpcContext = { supabase, activeRole: "driver", outbox: { enqueue } };
    const error = await callRpcOrEnqueue(ctx, "submit_fieldops_proof_v1", { p_outcome: "delivered" })
      .catch((reason: unknown) => reason);
    expect(error).toMatchObject({ code: "23514", details: "fieldops_handover_mode_invalid" });
    expect(isRetryableRpcError(error)).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
    expect(resolveMobileV2PodProofRefusal(error, EN_STRINGS.pod)?.kind).toBe("handover_mode");
  });

  test("a queued completion the server refuses is marked dead, not retried", async () => {
    const store = createMemoryOutboxStore();
    const outbox = createOutbox(store);
    const entry = await outbox.enqueue({ rpc: "submit_fieldops_proof_v1", args: { p_outcome: "delivered" } });
    const { supabase, calls } = supabaseReturning({ data: null, error: signatureRefusal });
    const result = await drainMobileV2Outbox({ supabase, outbox });
    expect(result).toMatchObject({ attempted: 1, succeeded: 0, dead: 1 });
    expect((await store.get(entry.id))?.status).toBe("dead");
    await drainMobileV2Outbox({ supabase, outbox, force: true });
    expect(calls).toHaveLength(1);
  });

  test("network faults stay retryable", () => {
    expect(isRetryableRpcError(Object.assign(new Error("Network request failed"), { code: "" }))).toBe(true);
  });
});

describe("V2 handover strings and shared rule", () => {
  const keys = [
    "handoverTitle", "handoverA11y", "handoverRequires", "handoverLoading", "handoverUnavailable",
    "handoverRetry", "handoverGate", "handoverModeRefused", "signatureRefused",
  ] as const;

  test.each(keys)("Arabic text exists for pod.%s", (key) => {
    expect(EN_STRINGS.pod[key].trim()).not.toBe("");
    expect(AR_STRINGS.pod[key]).toMatch(/[؀-ۿ]/);
  });

  test("the older composer and the V2 wizard import the same signature rule", () => {
    const app = fs.readFileSync(path.join(ROOT, "apps/fieldops/App.tsx"), "utf8");
    const v2 = fs.readFileSync(path.join(ROOT, "apps/fieldops/src/mobile-v2-pod-handover.ts"), "utf8");
    expect(app).toMatch(/resolveComposerSignatureRequired[\s\S]*?from "\.\/src\/mobile-composer-pod"/);
    expect(v2).toContain('import { resolveComposerSignatureRequired } from "./mobile-composer-pod";');
    expect(v2).not.toMatch(/requires_signature/);
  });
});
