import {
  MOBILE_V2_BATCH_MAX_RECORDS,
  mobileV2BatchCacheKey,
  mobileV2BatchScopeFromPolicyContext,
  persistMobileV2BatchSnapshot,
  readMobileV2BatchSnapshot,
} from "../../../apps/fieldops/src/mobile-fieldops-batch-storage";

function records(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `stop-${index}`,
    idempotencyKey: `route-run-1:stop-${index}`,
    payload: { sequence: index, synthetic: true },
  }));
}

function cache() {
  const entries = new Map<string, unknown>();
  const writes: string[] = [];
  return {
    entries,
    writes,
    get: async (key: string) => entries.get(key) ?? null,
    set: async (key: string, value: unknown) => {
      writes.push(key);
      entries.set(key, JSON.parse(JSON.stringify(value)));
    },
  };
}

const scope = { userId: "driver-a", organizationId: "org-a" } as const;

describe("FieldOps SQLite-backed batch snapshots", () => {
  test.each([500, 5_000])("persists %s route records with one durable cache write", async (count) => {
    const store = cache();
    const result = await persistMobileV2BatchSnapshot({
      cache: store,
      scope,
      collection: "route-manifest",
      records: records(count),
      now: () => "2026-12-27T00:00:00.000Z",
    });

    expect(store.writes).toEqual([mobileV2BatchCacheKey(scope, "route-manifest")]);
    expect(result.records).toHaveLength(count);
    expect(result.metadata).toBeUndefined();
    const readback = await readMobileV2BatchSnapshot(store, scope, "route-manifest");
    expect(readback).not.toBeNull();
    expect(readback?.scope).toEqual(scope);
    expect(readback?.records).toHaveLength(count);
    expect(readback?.records[0]).toMatchObject({ id: "stop-0" });
    expect(readback?.records[count - 1]).toMatchObject({ id: `stop-${count - 1}` });
  });

  test("replaying a snapshot is idempotent and never crosses tenant keys", async () => {
    const store = cache();
    const first = records(500);
    await persistMobileV2BatchSnapshot({ cache: store, scope, collection: "hub-pickup", records: first });
    await persistMobileV2BatchSnapshot({ cache: store, scope, collection: "hub-pickup", records: first });
    expect(store.entries.size).toBe(1);
    expect(store.writes).toHaveLength(2);

    const otherScope = { userId: "driver-b", organizationId: "org-a" } as const;
    expect(mobileV2BatchCacheKey(scope, "hub-pickup")).not.toBe(mobileV2BatchCacheKey(otherScope, "hub-pickup"));
    await expect(readMobileV2BatchSnapshot(store, otherScope, "hub-pickup")).resolves.toBeNull();
  });

  test("rejects duplicate identities and oversized snapshots before touching storage", async () => {
    const store = cache();
    await expect(persistMobileV2BatchSnapshot({
      cache: store,
      scope,
      collection: "route-manifest",
      records: [
        { id: "same", idempotencyKey: "one", payload: {} },
        { id: "same", idempotencyKey: "two", payload: {} },
      ],
    })).rejects.toThrow("duplicate identity");
    await expect(persistMobileV2BatchSnapshot({
      cache: store,
      scope,
      collection: "route-manifest",
      records: records(MOBILE_V2_BATCH_MAX_RECORDS + 1),
    })).rejects.toThrow("exceeds");
    expect(store.writes).toHaveLength(0);
  });

  test("does not derive a cache scope from a partial policy context", () => {
    expect(mobileV2BatchScopeFromPolicyContext({ organization_id: "org-a" })).toBeNull();
    expect(mobileV2BatchScopeFromPolicyContext({ user_id: "driver-a" })).toBeNull();
    expect(mobileV2BatchScopeFromPolicyContext({ user_id: "driver-a", organization_id: "org-a" })).toEqual(scope);
  });
});
