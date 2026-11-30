// #1030: the V2 lookup reader keeps the last good handover-mode list on the
// device, scoped to tenant and user, and falls back to it when the device is
// offline, so a driver can still commit a delivery for sync. Synthetic ids
// and labels only.
import type { SupabaseClient } from "@supabase/supabase-js";

import { buildMobileV2PodCloseoutEvidence } from "../../../apps/fieldops/src/mobile-v2-pod-closeout-evidence";
import {
  MOBILE_V2_HANDOVER_MODE_CATEGORY,
  resolveMobileV2HandoverMode,
} from "../../../apps/fieldops/src/mobile-v2-pod-handover";
import {
  callRpcOrEnqueue,
  mobileV2LookupCacheKey,
  readMobileV2LookupValues,
  type MobileV2LookupCache,
  type MobileV2OutboxHandle,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";

const ORG_A = "00000000-0000-4000-8000-00000000a001";
const ORG_B = "00000000-0000-4000-8000-00000000b001";
const USER_A = "00000000-0000-4000-8000-00000000a002";
const USER_B = "00000000-0000-4000-8000-00000000b002";
const STOP_ID = "00000000-0000-4000-8000-000000001030";
const PHOTO_ID = "00000000-0000-4000-8000-000000001031";
const NOW = new Date("2026-06-01T12:00:00.000Z");

const serverRows = [
  { value: "named_recipient", label: "Synthetic named recipient", is_default: true, metadata: { requires_signature: false } },
  { value: "mailroom", label: "Synthetic mailroom", is_default: false, metadata: { requires_signature: false } },
];

type RpcResult = { data: unknown; error: { message: string; code?: string } | null };

function supabaseReturning(result: RpcResult): SupabaseClient {
  const rpc = async () => result;
  return { rpc, schema: () => ({ rpc }) } as unknown as SupabaseClient;
}

const online = () => supabaseReturning({ data: serverRows, error: null });
const offline = () => supabaseReturning({ data: null, error: { message: "Network request failed" } });

function memoryCache(): MobileV2LookupCache & { readonly entries: Map<string, unknown> } {
  const entries = new Map<string, unknown>();
  return {
    entries,
    get: async (key) => (entries.has(key) ? JSON.parse(JSON.stringify(entries.get(key))) : null),
    set: async (key, value) => { entries.set(key, JSON.parse(JSON.stringify(value))); },
  };
}

function cacheFor(store: MobileV2LookupCache, organizationId: string, userId: string) {
  const key = mobileV2LookupCacheKey({ organization_id: organizationId, user_id: userId }, MOBILE_V2_HANDOVER_MODE_CATEGORY);
  if (key === null) throw new Error("expected a scoped cache key");
  return { store, key, now: () => NOW };
}

describe("V2 handover modes offline (#1030)", () => {
  test.each(["delivered", "partial"] as const)(
    "a %s delivery commits offline with the cached mode list and is queued for sync",
    async (outcome) => {
      const store = memoryCache();
      const cache = cacheFor(store, ORG_A, USER_A);
      await readMobileV2LookupValues(online(), MOBILE_V2_HANDOVER_MODE_CATEGORY, cache);
      expect(store.entries.get(cache.key)).toEqual({ fetched_at: NOW.toISOString(), rows: serverRows });

      // The app restarts offline: no list in memory, the read fails, the device copy answers.
      const modes = await readMobileV2LookupValues(offline(), MOBILE_V2_HANDOVER_MODE_CATEGORY, cache);
      expect(modes.map((mode) => mode.value)).toEqual(["named_recipient", "mailroom"]);
      const handoverMode = resolveMobileV2HandoverMode(modes, "mailroom");
      expect(handoverMode).toBe("mailroom");

      const enqueued: Array<{ rpc: string; args: Record<string, unknown> }> = [];
      const outbox: MobileV2OutboxHandle = {
        async enqueue(input) {
          enqueued.push({ rpc: input.rpc, args: input.args });
          return undefined;
        },
      };
      const evidence = buildMobileV2PodCloseoutEvidence({
        methods: ["photo"],
        capturedAt: NOW.toISOString(),
        artifactIds: [PHOTO_ID],
        handoverMode,
        signatureArtifactId: null,
      });
      await expect(callRpcOrEnqueue({ supabase: offline(), activeRole: "driver", outbox }, "submit_fieldops_proof_v1", {
        p_stop_id: STOP_ID,
        p_outcome: outcome,
        p_evidence: evidence,
        p_idempotency_key: "00000000-0000-4000-8000-000000001032",
      })).rejects.toThrow(/Network request failed/);
      expect(enqueued).toHaveLength(1);
      expect(enqueued[0]).toMatchObject({
        rpc: "submit_fieldops_proof_v1",
        args: { p_outcome: outcome, p_evidence: { handover_mode: "mailroom" } },
      });
    },
  );

  test("a cached mode whose effective dates have ended, not yet begun, or that is not active is not offered", async () => {
    const store = memoryCache();
    const cache = cacheFor(store, ORG_A, USER_A);
    await store.set(cache.key, {
      fetched_at: "2026-05-01T00:00:00.000Z",
      rows: [
        { ...serverRows[0], status: "active", effective_from: "2026-01-01T00:00:00.000Z", effective_until: null },
        { ...serverRows[1], status: "active", effective_until: "2026-05-31T00:00:00.000Z" },
        { value: "locker", label: "Synthetic locker", status: "active", effective_from: "2026-07-01T00:00:00.000Z" },
        { value: "neighbour", label: "Synthetic neighbour", status: "inactive" },
      ],
    });
    const modes = await readMobileV2LookupValues(offline(), MOBILE_V2_HANDOVER_MODE_CATEGORY, cache);
    expect(modes.map((mode) => mode.value)).toEqual(["named_recipient"]);
  });

  test("the cache is scoped so another tenant or user does not read it", async () => {
    const store = memoryCache();
    const own = cacheFor(store, ORG_A, USER_A);
    await readMobileV2LookupValues(online(), MOBILE_V2_HANDOVER_MODE_CATEGORY, own);

    for (const [organizationId, userId] of [[ORG_B, USER_A], [ORG_A, USER_B], [ORG_B, USER_B]]) {
      const other = cacheFor(store, organizationId, userId);
      expect(other.key).not.toBe(own.key);
      await expect(readMobileV2LookupValues(offline(), MOBILE_V2_HANDOVER_MODE_CATEGORY, other))
        .rejects.toThrow(/Network request failed/);
    }
    // Without both ids there is no key, so nothing is stored or read.
    expect(mobileV2LookupCacheKey({ organization_id: ORG_A }, MOBILE_V2_HANDOVER_MODE_CATEGORY)).toBeNull();
    expect(mobileV2LookupCacheKey({ user_id: USER_A }, MOBILE_V2_HANDOVER_MODE_CATEGORY)).toBeNull();
    expect(mobileV2LookupCacheKey(undefined, MOBILE_V2_HANDOVER_MODE_CATEGORY)).toBeNull();
  });

  test("a server refusal is not masked by the cached list", async () => {
    const store = memoryCache();
    const cache = cacheFor(store, ORG_A, USER_A);
    await readMobileV2LookupValues(online(), MOBILE_V2_HANDOVER_MODE_CATEGORY, cache);
    const refused = supabaseReturning({ data: null, error: { message: "category not allowed for current role", code: "42501" } });
    await expect(readMobileV2LookupValues(refused, MOBILE_V2_HANDOVER_MODE_CATEGORY, cache))
      .rejects.toMatchObject({ code: "42501" });
  });
});
