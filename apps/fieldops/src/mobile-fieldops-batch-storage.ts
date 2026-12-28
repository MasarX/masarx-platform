import type { KeyValueStore } from "@masarx/mobile-core";

/** The cache contract is intentionally the same small contract used by the native SQLite layer. */
export type MobileV2BatchCache = Pick<KeyValueStore, "get" | "set">;

export type MobileV2BatchScope = {
  readonly userId: string;
  readonly organizationId: string;
};

export type MobileV2BatchRecord = {
  readonly id: string;
  /** Stable operation identity. Replaying the same snapshot never duplicates rows. */
  readonly idempotencyKey: string;
  readonly payload: unknown;
};

export type MobileV2BatchSnapshot = {
  readonly version: 1;
  readonly collection: string;
  readonly scope: MobileV2BatchScope;
  readonly records: ReadonlyArray<MobileV2BatchRecord>;
  readonly metadata?: unknown;
  readonly updatedAt: string;
};

const MAX_BATCH_RECORDS = 5_000;
const COLLECTION_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/;

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function scopePart(value: string, name: string): string {
  const result = text(value);
  if (result === null) throw new Error(`FieldOps batch scope requires ${name}.`);
  return result;
}

export function mobileV2BatchCacheKey(scope: MobileV2BatchScope, collection: string): string {
  const userId = encodeURIComponent(scopePart(scope.userId, "userId"));
  const organizationId = encodeURIComponent(scopePart(scope.organizationId, "organizationId"));
  const name = text(collection)?.toLowerCase() ?? "";
  if (!COLLECTION_PATTERN.test(name)) throw new Error("Invalid FieldOps batch collection.");
  return `fieldops:batch:v1:${organizationId}:${userId}:${name}`;
}

/**
 * Extracts the two identity fields carried by the policy context. A cache is
 * disabled until both values are available, so an anonymous or partially
 * resolved session can never write a row that another tenant can read.
 */
export function mobileV2BatchScopeFromPolicyContext(
  context: Readonly<Record<string, unknown>> | undefined,
): MobileV2BatchScope | null {
  const userId = text(context?.user_id ?? context?.userId);
  const organizationId = text(context?.organization_id ?? context?.organizationId);
  return userId !== null && organizationId !== null ? { userId, organizationId } : null;
}

function normalizeRecord(record: MobileV2BatchRecord): MobileV2BatchRecord {
  const id = text(record.id);
  const idempotencyKey = text(record.idempotencyKey);
  if (id === null || idempotencyKey === null) throw new Error("FieldOps batch records require stable ids.");
  return { id, idempotencyKey, payload: record.payload };
}

function normalizeRecords(records: ReadonlyArray<MobileV2BatchRecord>): ReadonlyArray<MobileV2BatchRecord> {
  if (records.length > MAX_BATCH_RECORDS) throw new Error(`FieldOps batch exceeds ${MAX_BATCH_RECORDS} records.`);
  const ids = new Set<string>();
  const idempotencyKeys = new Set<string>();
  return records.map((record) => {
    const normalized = normalizeRecord(record);
    if (ids.has(normalized.id) || idempotencyKeys.has(normalized.idempotencyKey)) {
      throw new Error("FieldOps batch contains duplicate identity.");
    }
    ids.add(normalized.id);
    idempotencyKeys.add(normalized.idempotencyKey);
    return normalized;
  });
}

function parseSnapshot(value: unknown, scope: MobileV2BatchScope, collection: string): MobileV2BatchSnapshot | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.version !== 1 || row.collection !== collection || typeof row.updatedAt !== "string") return null;
  const savedScope = row.scope;
  if (savedScope === null || typeof savedScope !== "object" || Array.isArray(savedScope)) return null;
  const saved = savedScope as Record<string, unknown>;
  if (saved.userId !== scope.userId || saved.organizationId !== scope.organizationId || !Array.isArray(row.records)) return null;
  try {
    return {
      version: 1,
      collection,
      scope,
      records: normalizeRecords(row.records as MobileV2BatchRecord[]),
      updatedAt: row.updatedAt,
    };
  } catch {
    return null;
  }
}

/**
 * Persists a complete read snapshot with one cache write. Native SQLite
 * therefore performs one durable write for 500–5,000 rows instead of one
 * statement per row. The replacement is atomic at the KeyValueStore boundary.
 */
export async function persistMobileV2BatchSnapshot(input: {
  readonly cache: MobileV2BatchCache;
  readonly scope: MobileV2BatchScope;
  readonly collection: string;
  readonly records: ReadonlyArray<MobileV2BatchRecord>;
  readonly metadata?: unknown;
  readonly now?: () => string;
}): Promise<MobileV2BatchSnapshot> {
  const collection = text(input.collection)?.toLowerCase() ?? "";
  const scope = {
    userId: scopePart(input.scope.userId, "userId"),
    organizationId: scopePart(input.scope.organizationId, "organizationId"),
  };
  const key = mobileV2BatchCacheKey(scope, collection);
  const snapshot: MobileV2BatchSnapshot = {
    version: 1,
    collection,
    scope,
    records: normalizeRecords(input.records),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    updatedAt: input.now?.() ?? new Date().toISOString(),
  };
  await input.cache.set(key, snapshot);
  return snapshot;
}

export async function readMobileV2BatchSnapshot(
  cache: MobileV2BatchCache,
  scope: MobileV2BatchScope,
  collection: string,
): Promise<MobileV2BatchSnapshot | null> {
  const key = mobileV2BatchCacheKey(scope, collection);
  return parseSnapshot(await cache.get(key), scope, collection.toLowerCase());
}

export const MOBILE_V2_BATCH_MAX_RECORDS = MAX_BATCH_RECORDS;
