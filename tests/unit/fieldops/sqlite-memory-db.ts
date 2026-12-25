/** Runs the real SQLite stores on an in-memory database. Reset modules and mock "expo-sqlite" with `expoSqlite`. */
export function createMemorySqlite() {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(":memory:");
  const adapter = {
    execAsync: async (sql: string) => db.exec(sql),
    runAsync: async (sql: string, ...params: unknown[]) => db.prepare(sql).run(...params),
    getAllAsync: async (sql: string, ...params: unknown[]) => db.prepare(sql).all(...params),
  };
  return { db, expoSqlite: () => ({ openDatabaseAsync: async () => adapter }) };
}
