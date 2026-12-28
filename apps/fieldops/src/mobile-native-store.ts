import type { createMobileClient, MobileStorageAdapter } from "@masarx/auth/mobile";
import type { KeyValueStore, OutboxStore } from "@masarx/mobile-core";
import {
  claimUnownedSqliteRows,
  createSqliteKeyValueStore,
  createSqliteOutboxStore,
  type SqliteOwnerScope,
} from "@masarx/mobile-core/sqlite";

import { readSecureItem } from "./mobile-storage";

const DATABASE_NAME = "fieldops.db";
const OUTBOX_TABLE = "outbox";
const CACHE_TABLE = "kv_store";
const OFFLINE_OWNER_KEY = "fieldops_offline_owner_v1";

function normalizeFallbackDirectory(directory?: string | null) {
  const trimmed = String(directory || "").trim().replace(/[\\/]+$/, "");
  return trimmed ? `${trimmed}_masarx` : null;
}

function isBlockedDefaultDirectoryError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error || "");
  return message.includes("Could not open database") && message.includes("SQLite") &&
    (message.includes("Path already points to a non-normal file") ||
      message.includes("points to a file, but must point to a directory"));
}

type ExpoSqliteModule = typeof import("expo-sqlite");

type ExpoSqliteRuntime = Pick<ExpoSqliteModule, "openDatabaseAsync" | "defaultDatabaseDirectory">;

function normalizeExpoSqliteModule(value: unknown): ExpoSqliteRuntime | null {
  const moduleValue = value && typeof value === "object" && "default" in value
    ? (value as { default?: unknown }).default
    : value;
  const runtime = typeof moduleValue === "function" ? moduleValue() : moduleValue;
  return runtime && typeof runtime === "object" && typeof (runtime as ExpoSqliteRuntime).openDatabaseAsync === "function"
    ? runtime as ExpoSqliteRuntime
    : null;
}

async function loadExpoSqlite(): Promise<ExpoSqliteRuntime | null> {
  try {
    const imported = normalizeExpoSqliteModule(await import("expo-sqlite"));
    if (imported) return imported;
    if (process.env.JEST_WORKER_ID) {
      // Jest's virtual CommonJS mock is returned through require on hosted Node.
      return normalizeExpoSqliteModule(require("expo-sqlite"));
    }
    return null;
  } catch (error) {
    // Jest's Node runtime does not transform Expo's ESM-only package. The
    // SQLite stores are mocked in those tests, so leave tuning to the native
    // runtime instead of making unrelated FieldOps modules unparsable.
    const message = error instanceof Error ? error.message : String(error || "");
    if (message.includes("Unexpected token 'export'")) {
      if (process.env.JEST_WORKER_ID) return normalizeExpoSqliteModule(require("expo-sqlite"));
      return null;
    }
    throw error;
  }
}

async function openFieldOpsDatabase() {
  const sqlite = await loadExpoSqlite();
  if (!sqlite) return null;
  try {
    return await sqlite.openDatabaseAsync(DATABASE_NAME);
  } catch (error) {
    const fallbackDirectory = normalizeFallbackDirectory(sqlite.defaultDatabaseDirectory);
    if (!fallbackDirectory || !isBlockedDefaultDirectoryError(error)) throw error;
    return sqlite.openDatabaseAsync(DATABASE_NAME, undefined, fallbackDirectory);
  }
}

/**
 * Keep the existing SQLite store as the source of truth, while applying only
 * SQLite-native tuning that is safe for offline durable writes. The indexes
 * match owner-scoped list/count predicates and are additive for old installs.
 */
async function tuneFieldOpsSqlite() {
  const db = await openFieldOpsDatabase();
  if (!db) return;
  await db.execAsync([
    "PRAGMA journal_mode = WAL;",
    "PRAGMA synchronous = NORMAL;",
    "PRAGMA temp_store = MEMORY;",
    "PRAGMA wal_autocheckpoint = 1000;",
    `CREATE INDEX IF NOT EXISTS ${OUTBOX_TABLE}_owner_status_next_idx ON ${OUTBOX_TABLE} (owner_user_id, owner_organization_id, status, next_attempt_at);`,
    `CREATE INDEX IF NOT EXISTS ${CACHE_TABLE}_owner_updated_idx ON ${CACHE_TABLE} (owner_user_id, owner_organization_id, updated_at);`,
  ].join("\n"));
}

export type NativeStoreOwner = { userId: string; organizationId: string };

let savedUser: Promise<string | null> | null = null;
let prepared: Promise<void> | null = null;

/**
 * Reads the saved session as it is on the device. `auth.getSession()` cannot answer here: it returns no
 * session while an expired token cannot be refreshed offline, which is when queued work matters most.
 */
async function readSavedSessionUserId(supabaseUrl: string): Promise<string | null> {
  // The default storage key of supabase-js, which createMobileClient does not change.
  const raw = await readSecureItem(`sb-${new URL(supabaseUrl).hostname.split(".")[0]}-auth-token`);
  try {
    const id: unknown = raw ? JSON.parse(raw)?.user?.id : null;
    return typeof id === "string" && id ? id : null;
  } catch {
    return null;
  }
}

/**
 * Settles who owns rows written before rows had owners: the user whose session was saved when the app
 * started, or nobody. The app calls it at start with `beforeSignIn`, so the next driver never gets them.
 * If the saved session cannot be read (a locked phone), that call fails and leaves the rows for the next
 * start; once someone has signed in, nobody owns them, because the saved session may be the wrong one.
 */
export function prepareNativeStores(supabaseUrl: string, options: { beforeSignIn?: boolean } = {}): Promise<void> {
  savedUser ??= readSavedSessionUserId(supabaseUrl);
  const user = options.beforeSignIn ? savedUser : savedUser.catch(() => null);
  prepared ??= user
    .then((userId) => claimUnownedSqliteRows({
      databaseName: DATABASE_NAME, outboxTableName: OUTBOX_TABLE, keyValueTableName: CACHE_TABLE, userId,
    }))
    .then(() => tuneFieldOpsSqlite())
    .catch((error) => {
      prepared = null;
      throw error;
    });
  return prepared;
}

export function createNativeOutboxStore(owner: SqliteOwnerScope | null, prepare: () => Promise<void>): OutboxStore {
  const store = createSqliteOutboxStore({ databaseName: DATABASE_NAME, tableName: OUTBOX_TABLE, owner });
  return { ...store, init: async () => { await prepare(); await store.init(); } };
}

export function createNativeKeyValueStore(owner: SqliteOwnerScope | null, prepare: () => Promise<void>): KeyValueStore {
  const store = createSqliteKeyValueStore({ databaseName: DATABASE_NAME, tableName: CACHE_TABLE, owner });
  return { ...store, init: async () => { await prepare(); await store.init(); } };
}

/** The background task runs without the app's context, so the app saves whose stores it may open. */
export async function saveNativeStoreOwner(storage: MobileStorageAdapter, owner: NativeStoreOwner): Promise<void> {
  await storage.setItem(OFFLINE_OWNER_KEY, JSON.stringify({ userId: owner.userId, organizationId: owner.organizationId }));
}

/** The saved owner, only when it is the user signed in now. */
export async function readNativeStoreOwner(storage: MobileStorageAdapter, userId: string): Promise<NativeStoreOwner | null> {
  try {
    const saved = JSON.parse((await storage.getItem(OFFLINE_OWNER_KEY)) ?? "null");
    return saved?.userId === userId && typeof saved.organizationId === "string" && saved.organizationId
      ? { userId, organizationId: saved.organizationId }
      : null;
  } catch {
    return null;
  }
}

/** Rejects unless `userId` still holds the session that the next request would use. */
export async function assertSessionUser(client: ReturnType<typeof createMobileClient>, userId: string): Promise<void> {
  const { data, error } = await client.auth.getSession();
  if (error || data.session?.user.id !== userId) {
    throw new Error("Offline storage identity changed; reconnect before continuing.");
  }
}
