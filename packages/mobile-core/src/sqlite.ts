import { defaultDatabaseDirectory, openDatabaseAsync, type SQLiteBindValue } from "expo-sqlite";

import type { OutboxEnqueueInput, OutboxEntry, OutboxEntryStatus, OutboxEntryVersion, OutboxListOptions, OutboxStore } from "./outbox";
import { normalizeOutboxDisplay, createOutboxId, createOutboxNow, normalizeOutboxLimit, normalizeOutboxDuration, DEFAULT_OUTBOX_STALE_IN_FLIGHT_MS } from "./outbox";
import { requireStoreScope, scopedStoreKey, type KeyValueStore, type StoreScope } from "./kv";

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
};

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

async function openDatabaseWithFallback(databaseName: string) {
  try {
    return await openDatabaseAsync(databaseName);
  } catch (error) {
    const fallbackDirectory = normalizeFallbackDirectory(defaultDatabaseDirectory);
    if (!fallbackDirectory || !isBlockedDefaultDirectoryError(error)) {
      throw error;
    }
    return openDatabaseAsync(databaseName, undefined, fallbackDirectory);
  }
}

function normalizeTableName(name?: string) {
  const trimmed = String(name || "").trim();
  if (!trimmed) return "outbox";
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(trimmed)) {
    throw new Error(`Invalid outbox table name: ${trimmed}`);
  }
  return trimmed;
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

/** Every read and write covers only rows owned by `scope`. Rows queued before owners were recorded stay untouched. */
export type SqliteOutboxStore = OutboxStore & {
  listOwnerlessIds: () => Promise<string[]>;
  /** Only for ids whose owner is proven to be this scope. */
  adoptOwnerless: (id: string) => Promise<void>;
};

const OWNED = "owner_user_id = ? AND owner_organization_id = ?";

export function createSqliteOutboxStore(params: {
  databaseName?: string;
  tableName?: string;
  scope?: StoreScope | null;
} = {}): SqliteOutboxStore {
  const { scope } = params;
  const databaseName = normalizeDatabaseName(params.databaseName);
  const tableName = normalizeTableName(params.tableName);
  let dbPromise: ReturnType<typeof openDatabaseAsync> | null = null;

  function getDb() {
    if (!dbPromise) {
      dbPromise = openDatabaseWithFallback(databaseName);
    }
    return dbPromise;
  }

  function owner(): [string, string] {
    const { userId, organizationId } = requireStoreScope(scope);
    return [userId, organizationId];
  }

  async function init() {
    owner();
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
      // NULL marks a row queued before owners were recorded; no scoped query matches it.
      for (const name of ["owner_user_id", "owner_organization_id"]) {
        if (!columns.some((column) => column.name === name)) {
          await db.execAsync(`ALTER TABLE ${tableName} ADD COLUMN ${name} TEXT NULL`);
        }
      }
      await db.execAsync("COMMIT");
    } catch (error) {
      await db.execAsync("ROLLBACK");
      throw error;
    }
  }

  async function enqueue(input: OutboxEnqueueInput) {
    const db = await getDb();
    const now = createOutboxNow();
    const id = input.id ?? createOutboxId();
    await db.runAsync(
      `INSERT INTO ${tableName} (id, rpc, transport, args_json, display_json, status, created_at, updated_at, attempt_count, next_attempt_at, last_error, owner_user_id, owner_organization_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      ...owner()
    );

    const existing = await get(id);
    if (!existing) {
      throw new Error(`Outbox insert did not persist entry id=${id}`);
    }
    return existing;
  }

  async function get(id: string) {
    const db = await getDb();
    const rows = await db.getAllAsync<SqliteRow>(
      `SELECT * FROM ${tableName} WHERE id = ? AND ${OWNED} LIMIT 1`,
      id,
      ...owner()
    );
    const row = rows[0];
    return row ? parseRow(row) : null;
  }

  async function list(params: OutboxListOptions = {}) {
    const db = await getDb();
    const limit = normalizeOutboxLimit(params.limit, 200);
    const statuses = Array.isArray(params.status) ? params.status.filter(Boolean) : [];
    const values: SQLiteBindValue[] = owner();
    const conditions: string[] = [OWNED];
    if (statuses.length) {
      conditions.push(`status IN (${statuses.map(() => "?").join(",")})`);
      values.push(...statuses);
    }
    if (params.before) {
      conditions.push("(created_at, id) < (?, ?)");
      values.push(params.before.created_at, params.before.id);
    }
    const rows = await db.getAllAsync<SqliteRow>(
      `SELECT * FROM ${tableName}
       WHERE ${conditions.join(" AND ")}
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
    const values = params.force === true ? [...owner(), limit] : [...owner(), now, limit];
    const rows = await db.getAllAsync<SqliteRow>(
      `SELECT * FROM ${tableName}
       WHERE ${OWNED} AND status IN ('queued','failed')
         ${retryGate}
       ORDER BY created_at ASC
       LIMIT ?`,
      ...(values as any[])
    );
    return rows.map(parseRow);
  }

  async function claimPending(params: { limit?: number; force?: boolean } = {}) {
    const db = await getDb();
    const limit = normalizeOutboxLimit(params.limit, 50);
    const now = createOutboxNow();
    const retryGate = params.force === true ? "" : "AND (next_attempt_at IS NULL OR next_attempt_at <= ?)";
    const values = params.force === true ? [...owner(), limit] : [...owner(), now, limit];

    await db.execAsync("BEGIN IMMEDIATE");
    try {
      const rows = await db.getAllAsync<SqliteRow>(
        `SELECT * FROM ${tableName}
         WHERE ${OWNED} AND status IN ('queued','failed')
           ${retryGate}
         ORDER BY created_at ASC
         LIMIT ?`,
        ...(values as any[])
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
  }

  async function countPending() {
    const db = await getDb();
    const rows = await db.getAllAsync<{ count: number }>(
      `SELECT COUNT(1) AS count FROM ${tableName} WHERE ${OWNED} AND status IN ('queued','failed')
       AND (next_attempt_at IS NULL OR next_attempt_at <= ?)`,
      ...owner(),
      createOutboxNow()
    );
    return Number(rows[0]?.count ?? 0);
  }

  async function update(id: string, patch: Partial<OutboxEntry>) {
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
    values.push(id, ...owner());

    await db.runAsync(
      `UPDATE ${tableName} SET ${fields.join(", ")} WHERE id = ? AND ${OWNED}`,
      ...values
    );
  }

  async function remove(id: string, expected?: OutboxEntryVersion) {
    const db = await getDb();
    if (expected) {
      await db.runAsync(
        `DELETE FROM ${tableName} WHERE id = ? AND status = ? AND created_at = ? AND updated_at = ? AND ${OWNED}`,
        id, expected.status, expected.created_at, expected.updated_at, ...owner(),
      );
      return;
    }
    await db.runAsync(`DELETE FROM ${tableName} WHERE id = ? AND ${OWNED}`, id, ...owner());
  }

  async function clear(params: { status?: OutboxEntryStatus[] } = {}) {
    const db = await getDb();
    const statuses = Array.isArray(params.status) ? params.status.filter(Boolean) : [];
    const values: SQLiteBindValue[] = owner();
    let where = ` WHERE ${OWNED}`;

    if (statuses.length) {
      where += ` AND status IN (${statuses.map(() => "?").join(",")})`;
      values.push(...statuses);
    }

    const res = await db.runAsync(`DELETE FROM ${tableName}${where}`, ...values);
    return res.changes;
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
    recoverStaleInFlight: async ({ olderThanMs }) => {
      const db = await getDb();
      const now = createOutboxNow();
      const threshold = new Date(Date.now() - normalizeOutboxDuration(olderThanMs, DEFAULT_OUTBOX_STALE_IN_FLIGHT_MS)).toISOString();
      const res = await db.runAsync(
        `UPDATE ${tableName}
         SET status = 'failed',
             next_attempt_at = ?,
             last_error = ?,
             updated_at = ?
         WHERE ${OWNED} AND status = 'in_flight'
           AND updated_at <= ?`,
        now,
        "Recovered stale in_flight entry",
        now,
        ...owner(),
        threshold
      );
      return res.changes;
    },
    assertCurrent: async () => { await requireStoreScope(scope).assertCurrent?.(); },
    listOwnerlessIds: async () => {
      const db = await getDb();
      const rows = await db.getAllAsync<{ id: string }>(`SELECT id FROM ${tableName} WHERE owner_user_id IS NULL`);
      return rows.map((row) => row.id);
    },
    adoptOwnerless: async (id) => {
      const db = await getDb();
      await db.runAsync(
        `UPDATE ${tableName} SET owner_user_id = ?, owner_organization_id = ? WHERE id = ? AND owner_user_id IS NULL`,
        ...owner(), id,
      );
    },
  };
}

/** Keys are stored per `scope`. Keys written before scoping stay in the table but are never returned. */
export type SqliteKeyValueStore = KeyValueStore & {
  /** Moves a pre-scoping key into this scope. Only for keys that name this scope's identity. */
  adoptOwnerless: (key: string) => Promise<void>;
};

export function createSqliteKeyValueStore(params: {
  databaseName?: string;
  tableName?: string;
  scope?: StoreScope | null;
} = {}): SqliteKeyValueStore {
  const scopedKey = (key: string) => `${scopedStoreKey("scope", params.scope)}:${key}`;
  const databaseName = normalizeDatabaseName(params.databaseName);
  const tableName = normalizeTableName(params.tableName || "kv_store");
  let dbPromise: ReturnType<typeof openDatabaseAsync> | null = null;

  function getDb() {
    if (!dbPromise) {
      dbPromise = openDatabaseWithFallback(databaseName);
    }
    return dbPromise;
  }

  async function init() {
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
  }

  async function get(key: string) {
    const db = await getDb();
    const rows = await db.getAllAsync<{ value_json: string }>(
      `SELECT value_json FROM ${tableName} WHERE key = ? LIMIT 1`,
      scopedKey(key)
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
    const db = await getDb();
    const now = createOutboxNow();
    await db.runAsync(
      `INSERT INTO ${tableName} (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      scopedKey(key),
      JSON.stringify(value ?? null),
      now
    );
  }

  async function remove(key: string) {
    const db = await getDb();
    await db.runAsync(`DELETE FROM ${tableName} WHERE key = ?`, scopedKey(key));
  }

  async function clear() {
    const db = await getDb();
    const prefix = scopedKey("");
    const res = await db.runAsync(`DELETE FROM ${tableName} WHERE substr(key, 1, length(?)) = ?`, prefix, prefix);
    return res.changes;
  }

  async function adoptOwnerless(key: string) {
    const db = await getDb();
    await db.runAsync(`UPDATE OR IGNORE ${tableName} SET key = ? WHERE key = ?`, scopedKey(key), key);
  }

  return { init, get, set, remove, clear, adoptOwnerless };
}
