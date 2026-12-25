export type KeyValueStore = {
  init: () => Promise<void>;
  get: (key: string) => Promise<unknown | null>;
  set: (key: string, value: unknown) => Promise<void>;
  remove: (key: string) => Promise<void>;
  clear: () => Promise<number>;
};

/** The verified identity that owns stored rows. `assertCurrent` rejects once the live session is someone else. */
export type StoreScope = { userId: string; organizationId: string; assertCurrent?: () => Promise<void> };

export function requireStoreScope(scope: StoreScope | null | undefined): StoreScope {
  if (!scope?.userId || !scope.organizationId) throw new Error("Offline storage requires an authenticated user and organization.");
  return scope;
}

export function scopedStoreKey(key: string, scope: StoreScope | null | undefined): string {
  const { userId, organizationId } = requireStoreScope(scope);
  return `${key}:${encodeURIComponent(userId)}:${encodeURIComponent(organizationId)}`;
}

export function stableStringify(value: unknown) {
  const seen = new WeakSet<object>();

  const normalize = (input: unknown): unknown => {
    if (input === null || typeof input !== "object") return input;
    if (seen.has(input as object)) return "[Circular]";
    seen.add(input as object);

    if (Array.isArray(input)) return input.map(normalize);

    const out: Record<string, unknown> = {};
    for (const key of Object.keys(input as Record<string, unknown>).sort()) {
      out[key] = normalize((input as Record<string, unknown>)[key]);
    }
    return out;
  };

  return JSON.stringify(normalize(value));
}

export function createCacheKey(parts: unknown) {
  return stableStringify(parts);
}
