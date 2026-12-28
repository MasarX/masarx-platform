import type { SQLiteBindValue } from "expo-sqlite";

import type { OutboxEnqueueInput, OutboxEntry, OutboxEntryStatus, OutboxEntryVersion, OutboxListOptions, OutboxStore } from "./outbox";
import { normalizeOutboxDisplay, createOutboxId, createOutboxNow, normalizeOutboxLimit, normalizeOutboxDuration, DEFAULT_OUTBOX_STALE_IN_FLIGHT_MS } from "./outbox";
import type { KeyValueStore } from "./kv";

type SqliteRow = {
  id: string;
  rpc: string;
  transport?: string;
  args_json: string;
  display_json?: string | null;
  status: string;
  created_at: string;
  updated_at: string;
  attempt_count: number;
  next_attempt_at: string | null;
  last_error: string | null;
  owner_user_id?: string | null;
};

type ExpoSqliteModule = typeof import("expo-sqlite");
type SqliteDatabase = Awaited<ReturnType<ExpoSqliteModule["openDatabaseAsync"]>>;

function isJestRuntime() {
  return typeof process !== "undefined" && typeof process.env?.JEST_WORKER_ID === "string";
}

/** Keep Expo's native-only ESM dependency out of non-SQLite Jest module loads. */
function loadExpoSqlite(): ExpoSqliteModule | null {
  try {
    return require("expo-sqlite") as ExpoSqliteModule;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error || "");
    if (isJestRuntime() && message.includes("Unexpected token 'export'")) return null;
    throw error;
  }
}

const expoSqlite = loadExpoSqlite();

function parseRow(row: SqliteRow): OutboxEntry {
  let args: unknown;
  try { args = JSON.parse(row.args_json); }
  catch { throw new Error("Invalid persisted outbox arguments."); }
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error("Invalid persisted outbox arguments.");
  }
  if (!["queued", "in_flight", "succeeded", "failed", "dead"].includes(row.status)) {
    throw new Error("Invalid persisted outbox status.");
  }
  let display: unknown;
  try { display = row.display_json ? JSON.parse(row.display_json) : undefined; }
  catch { display = undefined; }
  return {
    id: row.id,
    display: normalizeOutboxDisplay(display),
    rpc: row.rpc,
    transport: (row.transport === undefined ? "rpc" : row.transport) as OutboxEntry["transport"],
    args: args as Record<string, unknown>,
    status: row.status as OutboxEntryStatus,
    created_at: row.created_at,
    updated_at: row.updated_at,
    attempt_count: Number.isSafeInteger(row.attempt_count) && row.attempt_count >= 0
      ? row.attempt_count : 0,
    next_attempt_at: row.next_attempt_at ?? null,
    last_error: row.last_error ?? null,
    ...(typeof row.owner_user_id === "string" && row.owner_user_id.trim().length > 0
      ? { owner_user_id: row.owner_user_id }
      : {}),
  };
}

function normalizeDatabaseName(name?: string) {
  const trimmed = String(name || "").trim();
  return trimmed ? trimmed : "app.db";
}

function normalizeFallbackDirectory(directory?: string | null) {
  const trimmed = String(directory || "").trim().replace(/[\\/]+$/, "");
  return trimmed ? `${trimmed}_masarx` : null;
}

function isBlockedDefaultDirectoryError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error || "");
  return (
    message.includes("Could not open database") &&
    message.includes("SQLite") &&
    (message.includes("Path already points to a non-normal file") ||
      message.includes("points to a file, but must point to a directory"))
  );
}

async function enableSecureDelete(db: SqliteDatabase) {
  try {
    await db.execAsync("PRAGMA secure_delete = ON");
  } catch {
    // Minimal test adapters may not implement PRAGMA statements.
  }
}

async function truncateWalIfActive(db: SqliteDatabase) {
  try {
    await db.execAsync("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch {
    // Ignore when WAL mode is inactive or unsupported by the runtime.
  }
}

async function openDatabaseWithFallback(databaseName: string) {
  if (!expoSqlite) {
    throw new Error("expo-sqlite is unavailable in this runtime.");
  }
  const sqlite = expoSqlite;
  let db: SqliteDatabase;
  try {
    db = await sqlite.openDatabaseAsync(databaseName);
  } catch (error) {
    const fallbackDirectory = normalizeFallbackDirectory(sqlite.defaultDatabaseDirectory);
    if (!fallbackDirectory || !isBlockedDefaultDirectoryError(error)) {
      throw error;
    }
    db = await sqlite.openDatabaseAsync(databaseName, undefined, fallbackDirectory);
  }
  await enableSecureDelete(db);
  return db;
}

function normalizeTableName(name?: string) {
  const trimmed = String(name || "").trim();
  if (!trimmed) return "outbox";
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(trimmed)) {
    throw new Error(`Invalid outbox table name: ${trimmed}`);
  }
  return trimmed;
}

const sqliteTxQueues = new Map<string, Promise<unknown>>();

function withSqliteDatabaseLock<T>(databaseName: string, operation: () => Promise<T>): Promise<T> {
  const prev = sqliteTxQueues.get(databaseName) ?? Promise.resolve();
  const next = prev.then(operation, operation);
  sqliteTxQueues.set(databaseName, next.catch(() => undefined));
  return next;
}

function toSqliteBindValue(value: unknown): SQLiteBindValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    value instanceof Uint8Array
  ) {
    return value;
  }
  throw new TypeError(`Unsupported SQLite bind value type: ${typeof value}`);
}

/** Binds a store to the signed-in user: it reads, sends, counts and clears only that owner's rows. */
export type SqliteOwnerScope = { userId: string; organizationId: string; assertCurrent?: () => Promise<void> };

type SqliteStoreParams = {
  databaseName?: string;
  tableName?: string;
  /** Leave out for a store with no owner. `null` means the owner is not known yet, so every use fails. */
  owner?: SqliteOwnerScope | null;
};

const OWNER_REQUIRED = "Offline storage requires an authenticated user and organization.";

function ownerValues(owner: SqliteStoreParams["owner"]): [string, string] | null {
  if (owner === undefined) return null;
  if (!owner?.userId || !owner.organizationId) throw new Error(OWNER_REQUIRED);
  return [owner.userId, owner.organizationId];
}

function ownerKeyPrefix(userId: string, organizationId: string) {
  return `owner:${encodeURIComponent(userId)}:${encodeURIComponent(organizationId)}:`;
}

async function addOwnerColumns(db: SqliteDatabase, tableName: string) {
  const columns = await db.getAllAsync<{ name: string }>(`PRAGMA table_info(${tableName})`);
  for (const name of ["owner_user_id", "owner_organization_id"]) {
    if (!columns.some((column) => column.name === name)) {
      await db.execAsync(`ALTER TABLE ${tableName} ADD COLUMN ${name} TEXT NULL`);
    }
  }
}

/**
 * Gives rows written by app versions without owners to `userId`, the user whose session was saved on the
 * device when the app started. With no saved session they get the empty owner: kept, never shown or sent.
 * Run at every start before anyone can sign in, so rows from a temporary rollback are handled as well.
 * The organization is filled in when that user next opens an owned store.
 */
export async function claimUnownedSqliteRows(params: {
  databaseName?: string;
  outboxTableName?: string;
  keyValueTableName?: string;
  userId: string | null;
  /** Executes additive caller-owned SQL on the claimed database while its lock is held. */
  postClaimSql?: readonly string[];
}) {
  const outboxTable = normalizeTableName(params.outboxTableName);
  const keyValueTable = normalizeTableName(params.keyValueTableName || "kv_store");
  await createSqliteOutboxStore({ databaseName: params.databaseName, tableName: outboxTable }).init();
  await createSqliteKeyValueStore({ databaseName: params.databaseName, tableName: keyValueTable }).init();
  const db = await openDatabaseWithFallback(normalizeDatabaseName(params.databaseName));
  await withSqliteDatabaseLock(normalizeDatabaseName(params.databaseName), async () => {
    for (const table of [outboxTable, keyValueTable]) {
      await db.runAsync(`UPDATE ${table} SET owner_user_id = ? WHERE owner_user_id IS NULL`, params.userId ?? "");
    }
    if (params.postClaimSql?.length) await db.execAsync(params.postClaimSql.join("\n"));
  });
}

export function createSqliteOutboxStore(params: SqliteStoreParams = {}): OutboxStore {
  const databaseName = normalizeDatabaseName(params.databaseName);
  const tableName = normalizeTableName(params.tableName);
  const { owner } = params;
  let dbPromise: ReturnType<ExpoSqliteModule["openDatabaseAsync"]> | null = null;

  /** The extra condition that keeps every statement on the owner's own rows. */
  function owned(): { sql: string; values: string[] } {
    const values = ownerValues(owner);
    return values ? { sql: " AND owner_user_id = ? AND owner_organization_id = ?", values } : { sql: "", values: [] };
  }

  function getDb() {
    if (!dbPromise) {
      dbPromise = openDatabaseWithFallback(databaseName);
    }
    return dbPromise;
  }

  async function init() {
    ownerValues(owner);
    return withSqliteDatabaseLock(databaseName, async () => {
    const db = await getDb();
    await db.execAsync(
      [
        `CREATE TABLE IF NOT EXISTS ${tableName} (`,
        `  id TEXT PRIMARY KEY NOT NULL,`,
        `  rpc TEXT NOT NULL,`,
        `  args_json TEXT NOT NULL,`,
        `  status TEXT NOT NULL,`,
        `  created_at TEXT NOT NULL,`,
        `  updated_at TEXT NOT NULL,`,
        `  attempt_count INTEGER NOT NULL DEFAULT 0,`,
        `  next_attempt_at TEXT NULL,`,
        `  last_error TEXT NULL`,
        `);`,
        `CREATE INDEX IF NOT EXISTS ${tableName}_status_next_idx ON ${tableName} (status, next_attempt_at);`,
      ].join("\n")
    );
    // Additive upgrade: old queued rows remain RPCs. Serialize schema inspection
    // with upgrades from another store instance sharing this database.
    await db.execAsync("BEGIN IMMEDIATE");
    try {
      const columns = await db.getAllAsync<{ name: string }>(`PRAGMA table_info(${tableName})`);
      if (!columns.some((column) => column.name === "transport")) {
        await db.execAsync(`ALTER TABLE ${tableName} ADD COLUMN transport TEXT NOT NULL DEFAULT 'rpc'`);
      }
      if (!columns.some((column) => column.name === "display_json")) {
        await db.execAsync(`ALTER TABLE ${tableName} ADD COLUMN display_json TEXT NULL`);
      }
      await addOwnerColumns(db, tableName);
      await db.execAsync(`CREATE INDEX IF NOT EXISTS ${tableName}_owner_status_next_idx ON ${tableName} (owner_user_id, owner_organization_id, status, next_attempt_at)`);
      await db.execAsync("COMMIT");
    } catch (error) {
      await db.execAsync("ROLLBACK");
      throw error;
    }
    if (owned().values.length) {
      const [userId, organizationId] = owned().values;
      await db.runAsync(
        `UPDATE ${tableName} SET owner_organization_id = ? WHERE owner_user_id = ? AND owner_organization_id IS NULL`,
        organizationId, userId
      );
    }
    });
  }

  async function enqueue(input: OutboxEnqueueInput) {
    return withSqliteDatabaseLock(databaseName, async () => {
    const db = await getDb();
    const now = createOutboxNow();
    const id = input.id ?? createOutboxId();
    const ownerColumns = owned().values;
    await db.runAsync(
      `INSERT INTO ${tableName} (id, rpc, transport, args_json, display_json, status, created_at, updated_at, attempt_count, next_attempt_at, last_error${ownerColumns.length ? ", owner_user_id, owner_organization_id" : ""})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${ownerColumns.length ? ", ?, ?" : ""})
       ON CONFLICT(id) DO NOTHING`,
      id,
      input.rpc,
      input.transport ?? "rpc",
      JSON.stringify(input.args ?? {}),
      JSON.stringify(normalizeOutboxDisplay(input.display)) ?? null,
      "queued",
      now,
      now,
      0,
      null,
      null,
      ...ownerColumns
    );

    const existing = await get(id);
    if (!existing) {
      throw new Error(`Outbox insert did not persist entry id=${id}`);
    }
    return existing;
    });
  }

  async function get(id: string) {
    const db = await getDb();
    const own = owned();
    const rows = await db.getAllAsync<SqliteRow>(
      `SELECT * FROM ${tableName} WHERE id = ?${own.sql} LIMIT 1`,
      id,
      ...own.values
    );
    const row = rows[0];
    return row ? parseRow(row) : null;
  }

  async function list(params: OutboxListOptions = {}) {
    const db = await getDb();
    const limit = normalizeOutboxLimit(params.limit, 200);
    const statuses = Array.isArray(params.status) ? params.status.filter(Boolean) : [];
    const values: SQLiteBindValue[] = [];
    const conditions: string[] = [];
    if (statuses.length) {
      conditions.push(`status IN (${statuses.map(() => "?").join(",")})`);
      values.push(...statuses);
    }
    if (params.before) {
      conditions.push("(created_at, id) < (?, ?)");
      values.push(params.before.created_at, params.before.id);
    }
    const own = owned();
    values.push(...own.values);
    const where = `WHERE ${conditions.join(" AND ") || "1 = 1"}${own.sql}`;

    const rows = await db.getAllAsync<SqliteRow>(
      `SELECT * FROM ${tableName}
       ${where}
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
      ...values,
      limit
    );
    return rows.map(parseRow);
  }

  async function listPending(params: { limit?: number; force?: boolean } = {}) {
    const db = await getDb();
    const limit = normalizeOutboxLimit(params.limit, 50);
    const now = createOutboxNow();
    const retryGate = params.force === true ? "" : "AND (next_attempt_at IS NULL OR next_attempt_at <= ?)";
    const own = owned();
    const values: SQLiteBindValue[] = params.force === true ? [...own.values, limit] : [now, ...own.values, limit];
    const rows = await db.getAllAsync<SqliteRow>(
      `SELECT * FROM ${tableName}
       WHERE status IN ('queued','failed')
         ${retryGate}${own.sql}
       ORDER BY created_at ASC
       LIMIT ?`,
      ...values
    );
    return rows.map(parseRow);
  }

  async function claimPending(params: { limit?: number; force?: boolean } = {}) {
    // Claimed rows are about to be sent with the current session, so it must still be the owner's.
    await owner?.assertCurrent?.();
    return withSqliteDatabaseLock(databaseName, async () => {
    const db = await getDb();
    const limit = normalizeOutboxLimit(params.limit, 50);
    const now = createOutboxNow();
    const retryGate = params.force === true ? "" : "AND (next_attempt_at IS NULL OR next_attempt_at <= ?)";
    const own = owned();
    const values: SQLiteBindValue[] = params.force === true ? [...own.values, limit] : [now, ...own.values, limit];

    await db.execAsync("BEGIN IMMEDIATE");
    try {
      const rows = await db.getAllAsync<SqliteRow>(
        `SELECT * FROM ${tableName}
         WHERE status IN ('queued','failed')
           ${retryGate}${own.sql}
         ORDER BY created_at ASC
         LIMIT ?`,
        ...values
      );

      // Validate before claiming or committing; malformed commands must never replay.
      const entries = rows.map(parseRow);
      const ids = entries.map((entry) => entry.id).filter(Boolean);
        if (ids.length) {
          const placeholders = ids.map(() => "?").join(",");
          await db.runAsync(
            `UPDATE ${tableName}
             SET status = 'in_flight',
                 updated_at = ?
           WHERE id IN (${placeholders})
             AND status IN ('queued','failed')`,
            now,
            ...ids
          );
        }

      await db.execAsync("COMMIT");

      return entries.map((entry) => ({
        ...entry,
        status: "in_flight" as const,
        updated_at: now,
      }));
    } catch (error) {
      try {
        await db.execAsync("ROLLBACK");
      } catch {
        // Ignore rollback errors.
      }
      throw error;
    }
    });
  }

  async function countPending() {
    const db = await getDb();
    const own = owned();
    const rows = await db.getAllAsync<{ count: number }>(
      `SELECT COUNT(1) AS count FROM ${tableName} WHERE status IN ('queued','failed')
       AND (next_attempt_at IS NULL OR next_attempt_at <= ?)${own.sql}`,
      createOutboxNow(),
      ...own.values
    );
    return Number(rows[0]?.count ?? 0);
  }

  async function update(id: string, patch: Partial<OutboxEntry>) {
    return withSqliteDatabaseLock(databaseName, async () => {
    const db = await getDb();
    const fields: string[] = [];
    const values: SQLiteBindValue[] = [];

    if (patch.rpc) {
      fields.push("rpc = ?");
      values.push(patch.rpc);
    }
    if ("transport" in patch) {
      fields.push("transport = ?");
      values.push(patch.transport ?? "rpc");
    }
    if (patch.args) {
      fields.push("args_json = ?");
      values.push(JSON.stringify(patch.args));
    }
    if (patch.status) {
      fields.push("status = ?");
      values.push(patch.status);
    }
    if (typeof patch.attempt_count === "number") {
      fields.push("attempt_count = ?");
      values.push(patch.attempt_count);
    }
    if ("next_attempt_at" in patch) {
      fields.push("next_attempt_at = ?");
      values.push(patch.next_attempt_at ?? null);
    }
    if ("last_error" in patch) {
      fields.push("last_error = ?");
      values.push(patch.last_error ?? null);
    }
    if (patch.updated_at) {
      fields.push("updated_at = ?");
      values.push(patch.updated_at);
    }

    if (!fields.length) return;
    const own = owned();
    values.push(id, ...own.values);

    await db.runAsync(
      `UPDATE ${tableName} SET ${fields.join(", ")} WHERE id = ?${own.sql}`,
      ...values
    );
    });
  }

  async function remove(id: string, expected?: OutboxEntryVersion) {
    return withSqliteDatabaseLock(databaseName, async () => {
    const db = await getDb();
    const own = owned();
    if (expected) {
      await db.runAsync(
        `DELETE FROM ${tableName} WHERE id = ? AND status = ? AND created_at = ? AND updated_at = ?${own.sql}`,
        id, expected.status, expected.created_at, expected.updated_at, ...own.values,
      );
      return;
    }
    await db.runAsync(`DELETE FROM ${tableName} WHERE id = ?${own.sql}`, id, ...own.values);
    });
  }

  async function clear(params: { status?: OutboxEntryStatus[] } = {}) {
    return withSqliteDatabaseLock(databaseName, async () => {
    const db = await getDb();
    const statuses = Array.isArray(params.status) ? params.status.filter(Boolean) : [];
    const values: SQLiteBindValue[] = [];
    const own = owned();
    let where = "1 = 1";

    if (statuses.length) {
      where = `status IN (${statuses.map(() => "?").join(",")})`;
      values.push(...statuses);
    }
    values.push(...own.values);

    const res = await db.runAsync(`DELETE FROM ${tableName} WHERE ${where}${own.sql}`, ...values);
    if (res.changes > 0) await truncateWalIfActive(db);
    return res.changes;
    });
  }

  async function clearIfSynced(
    clearParams: {
      keyValueTableName?: string;
      hasUnsyncedKeyValue?: (key: string, value: unknown) => boolean;
    } = {},
  ): Promise<{ preservedUnsyncedWork: boolean }> {
    return withSqliteDatabaseLock(databaseName, async () => {
      const db = await getDb();
      const own = owned();
      const kvTable = normalizeTableName(clearParams.keyValueTableName || "kv_store");
      const ownerVals = ownerValues(owner);
      const prefix = ownerVals ? ownerKeyPrefix(...ownerVals) : "";

      await db.execAsync("BEGIN IMMEDIATE");
      try {
        const unsyncedOutbox = await db.getAllAsync<{ found: number }>(
          `SELECT 1 AS found FROM ${tableName} WHERE status <> 'succeeded'${own.sql} LIMIT 1`,
          ...own.values,
        );
        if (unsyncedOutbox.length > 0) {
          await db.execAsync("ROLLBACK");
          return { preservedUnsyncedWork: true };
        }

        const kvTableRows = await db.getAllAsync<{ name: string }>(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`,
          kvTable,
        );
        const hasKvTable = kvTableRows.length > 0;
        if (hasKvTable && clearParams.hasUnsyncedKeyValue) {
          const kvRows = ownerVals
            ? await db.getAllAsync<{ key: string; value_json: string }>(
                `SELECT key, value_json FROM ${kvTable} WHERE owner_user_id = ? AND owner_organization_id = ?`,
                ...ownerVals,
              )
            : await db.getAllAsync<{ key: string; value_json: string }>(
                `SELECT key, value_json FROM ${kvTable}`,
              );
          for (const row of kvRows) {
            const logicalKey = prefix && row.key.startsWith(prefix) ? row.key.slice(prefix.length) : row.key;
            let parsed: unknown = null;
            try {
              parsed = JSON.parse(row.value_json);
            } catch {
              await db.execAsync("ROLLBACK");
              return { preservedUnsyncedWork: true };
            }
            if (clearParams.hasUnsyncedKeyValue(logicalKey, parsed)) {
              await db.execAsync("ROLLBACK");
              return { preservedUnsyncedWork: true };
            }
          }
        }

        const outboxRes = await db.runAsync(
          `DELETE FROM ${tableName} WHERE 1 = 1${own.sql}`,
          ...own.values,
        );
        let kvChanges = 0;
        if (hasKvTable) {
          const kvRes = ownerVals
            ? await db.runAsync(
                `DELETE FROM ${kvTable} WHERE owner_user_id = ? AND owner_organization_id = ?`,
                ...ownerVals,
              )
            : await db.runAsync(`DELETE FROM ${kvTable}`);
          kvChanges = kvRes.changes;
        }

        await db.execAsync("COMMIT");
        if (outboxRes.changes + kvChanges > 0) await truncateWalIfActive(db);
        return { preservedUnsyncedWork: false };
      } catch (error) {
        try {
          await db.execAsync("ROLLBACK");
        } catch {
          // Ignore rollback errors.
        }
        throw error;
      }
    });
  }

  return {
    init,
    enqueue,
    get,
    list,
    listPending,
    claimPending,
    countPending,
    update,
    remove,
    clear,
    clearIfSynced,
    assertCurrent: owner?.assertCurrent,
    recoverStaleInFlight: async ({ olderThanMs }) => {
      return withSqliteDatabaseLock(databaseName, async () => {
      const db = await getDb();
      const now = createOutboxNow();
      const own = owned();
      const threshold = new Date(Date.now() - normalizeOutboxDuration(olderThanMs, DEFAULT_OUTBOX_STALE_IN_FLIGHT_MS)).toISOString();
      const res = await db.runAsync(
        `UPDATE ${tableName}
         SET status = 'failed',
             next_attempt_at = ?,
             last_error = ?,
             updated_at = ?
         WHERE status = 'in_flight'
           AND updated_at <= ?${own.sql}`,
        now,
        "Recovered stale in_flight entry",
        now,
        threshold,
        ...own.values
      );
      return res.changes;
      });
    },
  };
}

export function createSqliteKeyValueStore(params: SqliteStoreParams = {}): KeyValueStore {
  const databaseName = normalizeDatabaseName(params.databaseName);
  const tableName = normalizeTableName(params.tableName || "kv_store");
  const { owner } = params;
  let dbPromise: ReturnType<ExpoSqliteModule["openDatabaseAsync"]> | null = null;

  function getDb() {
    if (!dbPromise) {
      dbPromise = openDatabaseWithFallback(databaseName);
    }
    return dbPromise;
  }

  async function init() {
    ownerValues(owner);
    return withSqliteDatabaseLock(databaseName, async () => {
    const db = await getDb();
    await db.execAsync(
      [
        `CREATE TABLE IF NOT EXISTS ${tableName} (`,
        `  key TEXT PRIMARY KEY NOT NULL,`,
        `  value_json TEXT NOT NULL,`,
        `  updated_at TEXT NOT NULL`,
        `);`,
      ].join("\n")
    );
    await addOwnerColumns(db, tableName);
    await db.execAsync(`CREATE INDEX IF NOT EXISTS ${tableName}_owner_updated_idx ON ${tableName} (owner_user_id, owner_organization_id, updated_at)`);
    const values = ownerValues(owner);
    if (values) {
      const [userId, organizationId] = values;
      await db.runAsync(
        `UPDATE OR REPLACE ${tableName} SET owner_organization_id = ?, key = ? || key
         WHERE owner_user_id = ? AND owner_organization_id IS NULL`,
        organizationId, ownerKeyPrefix(userId, organizationId), userId
      );
    }
    });
  }

  /** Two owners can cache the same key, so the stored key carries the owner. */
  function storedKey(key: string) {
    const values = ownerValues(owner);
    return values ? `${ownerKeyPrefix(...values)}${key}` : key;
  }

  async function get(key: string) {
    const db = await getDb();
    const rows = await db.getAllAsync<{ value_json: string }>(
      `SELECT value_json FROM ${tableName} WHERE key = ? LIMIT 1`,
      storedKey(key)
    );
    const raw = rows[0]?.value_json;
    if (!raw) return null;
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }

  async function set(key: string, value: unknown) {
    return withSqliteDatabaseLock(databaseName, async () => {
    const db = await getDb();
    const now = createOutboxNow();
    const ownerColumns = ownerValues(owner) ?? [];
    await db.runAsync(
      `INSERT INTO ${tableName} (key, value_json, updated_at${ownerColumns.length ? ", owner_user_id, owner_organization_id" : ""})
       VALUES (?, ?, ?${ownerColumns.length ? ", ?, ?" : ""})
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      storedKey(key),
      JSON.stringify(value ?? null),
      now,
      ...ownerColumns
    );
    });
  }

  async function remove(key: string) {
    return withSqliteDatabaseLock(databaseName, async () => {
    const db = await getDb();
    await db.runAsync(`DELETE FROM ${tableName} WHERE key = ?`, storedKey(key));
    });
  }

  async function clear() {
    return withSqliteDatabaseLock(databaseName, async () => {
    const db = await getDb();
    const values = ownerValues(owner);
    const res = values
      ? await db.runAsync(`DELETE FROM ${tableName} WHERE owner_user_id = ? AND owner_organization_id = ?`, ...values)
      : await db.runAsync(`DELETE FROM ${tableName}`);
    if (res.changes > 0) await truncateWalIfActive(db);
    return res.changes;
    });
  }

  return { init, get, set, remove, clear };
}
