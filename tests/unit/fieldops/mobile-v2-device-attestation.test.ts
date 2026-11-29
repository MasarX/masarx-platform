// FieldOps V2 device attestation (#989).
//
// The V2 shell reuses the older screens' envelope builder
// (apps/fieldops/src/mobile-attestation-envelope.ts) and applies it once, in
// callRpc, for the RPCs listed in the tenant's mobile_attestation_policy.
// These tests cover both ways: writes carry a fresh envelope when the policy
// enforces them, and stay unchanged, fail closed or stay queued otherwise.
// Server checks (assert_mobile_attestation_for_ingest_v1) are not changed.

import type { SupabaseClient } from "@supabase/supabase-js";

jest.mock("../../../apps/fieldops/src/mobile-app-integrity", () => ({
  isExpoAppIntegrityAvailable: () => true,
  isIosAppIntegritySupported: () => true,
  prepareAndroidIntegrityTokenProviderAsync: jest.fn(async () => undefined),
  requestAndroidIntegrityCheckAsync: jest.fn(async (challenge: string) => `play-token-${challenge}`),
  generateIosAttestationKeyAsync: jest.fn(async () => "ios-key-1"),
  generateIosAssertionAsync: jest.fn(async (keyId: string, challenge: string) => `assert-${keyId}-${challenge}`),
  attestIosKeyAsync: jest.fn(async () => "attest-object"),
}));

import {
  createMobileAttestRpc,
  MOBILE_ATTESTATION_KEY_ID_STORAGE_KEY,
  type MobileAttestRpcDeps,
} from "../../../apps/fieldops/src/mobile-attestation-envelope";
import {
  callRpcOrEnqueue,
  drainMobileV2Outbox,
  withMobileV2Attestation,
  type MobileV2AttestRpc,
  type MobileV2OutboxDrainBundle,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";

const ENFORCED_RPCS = [
  "register_user_device_v1",
  "record_location_ping_v1",
  "record_scan_event_v1",
  "open_ops_session_v1",
];

const PAYLOADS: Record<string, Record<string, unknown>> = {
  register_user_device_v1: { p_device: { device_identifier_sha256: "a1b2", platform: "android", metadata: { app: "fieldops" } } },
  record_location_ping_v1: { p_ping: { device_id: "dev-0001", lat: 24.7, lng: 46.7, metadata: { source: "mobile" } } },
  record_scan_event_v1: { p_scan: { device_id: "dev-0001", barcode: "SYN-0001", resource_id: "res-0001" } },
  open_ops_session_v1: { p_input: { device_id: "dev-0001", session_type: "driver_shift" } },
};

function enforcePolicyRow(extra: Record<string, unknown> = {}) {
  return {
    value: {
      enabled: true,
      mode: "enforce",
      enforce_rpcs: ENFORCED_RPCS,
      android_cloud_project_number: "123456789",
      ...extra,
    },
  };
}

type Call = { schema: "public" | "api"; name: string; params: Record<string, unknown> };

/** Fake client: root .rpc() issues challenges; .schema("api").rpc() takes writes. */
function makeClient(options: { writeError?: string } = {}) {
  const calls: Call[] = [];
  let seq = 0;
  const handle = async (schema: Call["schema"], name: string, params: Record<string, unknown>) => {
    calls.push({ schema, name, params });
    if (name === "issue_mobile_attestation_challenge_v1") {
      seq += 1;
      return { data: [{ challenge_id: `ch-${seq}`, challenge: `nonce-${seq}` }], error: null };
    }
    if (options.writeError !== undefined) {
      return { data: null, error: { message: options.writeError } };
    }
    return { data: [{ ok: true }], error: null };
  };
  const client = {
    calls,
    rpc: (name: string, params: Record<string, unknown>) => handle("public", name, params),
    schema: () => ({ rpc: (name: string, params: Record<string, unknown>) => handle("api", name, params) }),
  };
  return client as unknown as SupabaseClient & { calls: Call[] };
}

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: async (key: string) => map.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

function makeAttest(
  client: SupabaseClient,
  overrides: Partial<MobileAttestRpcDeps> = {},
): { attest: MobileV2AttestRpc; readOnline: jest.Mock } {
  const readOnline = jest.fn(async () => true);
  const attest = createMobileAttestRpc({
    client,
    storage: memoryStorage(),
    readPolicyRow: async () => enforcePolicyRow(),
    readOnline,
    platform: "android",
    isDevice: true,
    fallbackResourceId: null,
    ...overrides,
  });
  return { attest, readOnline };
}

function challengeCalls(client: { calls: Call[] }) {
  return client.calls.filter((c) => c.name === "issue_mobile_attestation_challenge_v1");
}

function payloadOf(params: Record<string, unknown>) {
  return Object.values(params)[0] as Record<string, any>;
}

function drainBundle(): MobileV2OutboxDrainBundle & { entries: Array<{ rpc: string; args: Record<string, unknown> }> } {
  const entries: Array<{ rpc: string; args: Record<string, unknown> }> = [];
  return {
    entries,
    async enqueue(input) {
      entries.push({ rpc: input.rpc, args: input.args });
      return undefined;
    },
    async sync(executor) {
      const slice = entries.splice(0, entries.length);
      let succeeded = 0;
      let failed = 0;
      for (const entry of slice) {
        try {
          await executor(entry.rpc, entry.args);
          succeeded += 1;
        } catch {
          failed += 1;
          entries.push(entry);
        }
      }
      return { attempted: slice.length, succeeded, failed, dead: 0 };
    },
    async countPending() {
      return entries.length;
    },
  };
}

describe("V2 attestation when the policy is off or does not cover the RPC", () => {
  test("policy off: params are returned as-is and no challenge is issued", async () => {
    const client = makeClient();
    const { attest, readOnline } = makeAttest(client, { readPolicyRow: async () => null });
    const params = PAYLOADS.record_scan_event_v1;
    await expect(attest("record_scan_event_v1", params)).resolves.toBe(params);
    expect(client.calls).toHaveLength(0);
    expect(readOnline).not.toHaveBeenCalled();
  });

  test("RPC outside enforce_rpcs: params unchanged", async () => {
    const client = makeClient();
    const { attest } = makeAttest(client, {
      readPolicyRow: async () => enforcePolicyRow({ enforce_rpcs: ["register_user_device_v1"] }),
    });
    const params = PAYLOADS.record_location_ping_v1;
    await expect(attest("record_location_ping_v1", params)).resolves.toBe(params);
    expect(challengeCalls(client)).toHaveLength(0);
  });

  test("no attestRpc wired (preview): withMobileV2Attestation returns the same params", async () => {
    const params = PAYLOADS.open_ops_session_v1;
    await expect(withMobileV2Attestation({}, "open_ops_session_v1", params)).resolves.toBe(params);
  });
});

describe("V2 attestation when the policy enforces the RPC", () => {
  test.each(ENFORCED_RPCS)("Android %s carries a fresh Play Integrity envelope in payload metadata", async (rpc) => {
    const client = makeClient();
    const { attest } = makeAttest(client);
    const params = Object.freeze({ ...PAYLOADS[rpc] });
    const out = await attest(rpc, params);

    const [challenge] = challengeCalls(client);
    expect(challenge.params.p_input).toMatchObject({ rpc_name: rpc, metadata: { app: "fieldops", source: "mobile" } });
    const payload = payloadOf(out);
    expect(payload.metadata.attestation).toEqual({
      provider: "android_play_integrity",
      challenge_id: "ch-1",
      challenge: "nonce-1",
      generated_at: expect.any(String),
      integrity_token: "play-token-nonce-1",
    });
    // Other payload fields and metadata survive; the input object is not mutated.
    expect(payload).toMatchObject(Object.fromEntries(Object.entries(payloadOf(params)).filter(([k]) => k !== "metadata")));
    expect(payloadOf(params).metadata?.attestation).toBeUndefined();
  });

  test("challenge is bound to the payload's device and resource ids", async () => {
    const client = makeClient();
    const { attest } = makeAttest(client, { fallbackResourceId: "res-fallback" });
    await attest("record_scan_event_v1", PAYLOADS.record_scan_event_v1);
    await attest("record_location_ping_v1", PAYLOADS.record_location_ping_v1);
    const [scan, ping] = challengeCalls(client);
    expect(scan.params.p_input).toMatchObject({ device_id: "dev-0001", resource_id: "res-0001" });
    expect(ping.params.p_input).toMatchObject({ device_id: "dev-0001", resource_id: "res-fallback" });
  });

  test("iOS creates the App Attest key once, stores it and asserts each challenge", async () => {
    const client = makeClient();
    const storage = memoryStorage();
    const { attest } = makeAttest(client, { platform: "ios", storage });
    const first = payloadOf(await attest("register_user_device_v1", PAYLOADS.register_user_device_v1));
    const second = payloadOf(await attest("open_ops_session_v1", PAYLOADS.open_ops_session_v1));
    expect(first.metadata.attestation).toMatchObject({ provider: "ios_app_attest", key_id: "ios-key-1", assertion: "assert-ios-key-1-nonce-1" });
    expect(second.metadata.attestation).toMatchObject({ key_id: "ios-key-1", challenge_id: "ch-2" });
    expect(storage.map.get(MOBILE_ATTESTATION_KEY_ID_STORAGE_KEY)).toBe("ios-key-1");
  });

  test("enforce on a non-native build fails closed before any challenge", async () => {
    const client = makeClient();
    const { attest } = makeAttest(client, { isDevice: false });
    await expect(attest("register_user_device_v1", PAYLOADS.register_user_device_v1)).rejects.toThrow(
      "Attestation requires a native device build.",
    );
    expect(client.calls).toHaveLength(0);
  });

  test("enforce while offline fails closed", async () => {
    const client = makeClient();
    const { attest } = makeAttest(client, { readOnline: async () => false });
    await expect(attest("record_location_ping_v1", PAYLOADS.record_location_ping_v1)).rejects.toThrow(
      "Attestation requires an online connection.",
    );
  });

  test("monitor mode: an attestation failure leaves the write unchanged", async () => {
    const client = makeClient();
    const { attest } = makeAttest(client, {
      isDevice: false,
      readPolicyRow: async () => enforcePolicyRow({ mode: "monitor" }),
    });
    const params = PAYLOADS.record_scan_event_v1;
    await expect(attest("record_scan_event_v1", params)).resolves.toBe(params);
  });

  test("a policy read error is not treated as policy off", async () => {
    const client = makeClient();
    const { attest } = makeAttest(client, {
      readPolicyRow: async () => {
        throw new Error("Network request failed");
      },
    });
    await expect(attest("record_scan_event_v1", PAYLOADS.record_scan_event_v1)).rejects.toThrow("Network request failed");
  });
});

describe("V2 RPC execution point (callRpc via callRpcOrEnqueue and the outbox drainer)", () => {
  test("callRpcOrEnqueue sends the attested params", async () => {
    const client = makeClient();
    const { attest } = makeAttest(client);
    await callRpcOrEnqueue({ supabase: client, activeRole: "driver", attestRpc: attest }, "record_scan_event_v1", PAYLOADS.record_scan_event_v1);
    const write = client.calls.find((c) => c.name === "record_scan_event_v1");
    expect(write?.schema).toBe("api");
    expect(payloadOf(write!.params).metadata.attestation.challenge_id).toBe("ch-1");
  });

  test("attestation failure: the write is not sent", async () => {
    const client = makeClient();
    const { attest } = makeAttest(client, { isDevice: false });
    await expect(
      callRpcOrEnqueue({ supabase: client, activeRole: "driver", attestRpc: attest }, "record_scan_event_v1", PAYLOADS.record_scan_event_v1),
    ).rejects.toThrow(/record_scan_event_v1 attestation failed/);
    expect(client.calls.find((c) => c.name === "record_scan_event_v1")).toBeUndefined();
  });

  test("offline write is queued without an envelope and re-attested fresh on drain", async () => {
    const offline = makeClient({ writeError: "Network request failed" });
    const outbox = drainBundle();
    const { attest: attestOffline } = makeAttest(offline);
    await expect(
      callRpcOrEnqueue({ supabase: offline, activeRole: "driver", outbox, attestRpc: attestOffline }, "record_location_ping_v1", PAYLOADS.record_location_ping_v1),
    ).rejects.toThrow(/Network request failed/);
    expect(outbox.entries).toEqual([{ rpc: "record_location_ping_v1", args: PAYLOADS.record_location_ping_v1 }]);
    expect(payloadOf(outbox.entries[0].args).metadata.attestation).toBeUndefined();

    const online = makeClient();
    const { attest } = makeAttest(online);
    const result = await drainMobileV2Outbox({ supabase: online, outbox, force: true, attestRpc: attest });
    expect(result).toMatchObject({ succeeded: 1, failed: 0 });
    const write = online.calls.find((c) => c.name === "record_location_ping_v1");
    expect(payloadOf(write!.params).metadata).toMatchObject({ source: "mobile", attestation: { challenge_id: "ch-1" } });
  });

  test("drain with a failing attestation keeps the entry queued and sends nothing", async () => {
    const client = makeClient();
    const outbox = drainBundle();
    await outbox.enqueue({ rpc: "record_scan_event_v1", args: PAYLOADS.record_scan_event_v1 });
    const { attest } = makeAttest(client, { readOnline: async () => false });
    const result = await drainMobileV2Outbox({ supabase: client, outbox, force: true, attestRpc: attest });
    expect(result).toMatchObject({ succeeded: 0, failed: 1 });
    expect(outbox.entries).toHaveLength(1);
    expect(client.calls).toHaveLength(0);
  });

  test("no attestRpc: callRpcOrEnqueue sends the params unchanged", async () => {
    const client = makeClient();
    const params = PAYLOADS.open_ops_session_v1;
    await callRpcOrEnqueue({ supabase: client, activeRole: "driver" }, "open_ops_session_v1", params);
    expect(client.calls).toEqual([{ schema: "api", name: "open_ops_session_v1", params }]);
  });
});
