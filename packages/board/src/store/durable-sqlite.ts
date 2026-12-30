import type { SqliteDatabase } from 'experimental-a2/store-sqlite'
import { sqlite as a2Sqlite } from 'experimental-a2/store-sqlite'
import { positional, bind } from './sqlite-db.ts'
import { withinLimits } from './durable-limits.ts'
import { ddl, sqlTables, type Db, type Sql } from './sql.ts'
import type { BoardStore } from './types.ts'

/** What the store needs of a Durable Object's `ctx.storage`, whose class must be a `new_sqlite_classes` one. */
export type DurableStorage = {
  sql: { exec(query: string, ...values: unknown[]): { toArray(): Record<string, unknown>[] } }
  transactionSync<T>(body: () => T): T
}

type Row = Record<string, unknown>

function execute(storage: DurableStorage, query: string, values: readonly unknown[]): Row[] {
  const statement = withinLimits(query, values)
  return storage.sql.exec(statement.sql, ...statement.values).toArray()
}

/** A Durable Object's SQLite, shaped as the log's store takes one. */
export function durableDatabase(storage: DurableStorage): SqliteDatabase {
  const rows = (sql: string, values: unknown[]): Row[] => execute(storage, sql, values)
  return {
    exec: (sql) => void storage.sql.exec(sql),
    prepare: (sql) => ({
      all: (...values) => rows(sql, values),
      get: (...values) => rows(sql, values)[0],
      run(...values) {
        rows(sql, values)
        // Not the cursor's `rowsWritten`, which counts index rows too.
        return { changes: Number(rows('select changes() as changes', [])[0]!.changes) }
      },
    }),
    transaction: (body) => storage.transactionSync(body),
    // The object owns its storage: there's no handle to close.
    close() {},
  }
}

/** The board's tables on a Durable Object's SQLite: `sqliteDb`, on `transactionSync` instead of `begin`. */
function durableDb(storage: DurableStorage): Db {
  for (const statement of ddl('sqlite')) storage.sql.exec(statement)
  const run = (query: Sql): Row[] => {
    const { sql, order } = positional(query.text)
    return execute(storage, sql, order.map((at) => bind(query.values[at])))
  }
  return {
    all: async (query) => run(query),
    read: async (queries) => storage.transactionSync(() => queries.map(run)),
    commit: async (claim, writes) =>
      storage.transactionSync(() => {
        // A claim that takes nothing wrote nothing, so there's nothing to roll back.
        if (run(claim).length === 0) return false
        for (const write of writes) run(write)
        return true
      }),
    close: async () => {},
  }
}

/** A board in one Durable Object's SQLite, its log and board's tables side by side. */
export function durableSqlite(storage: DurableStorage): BoardStore {
  const log = a2Sqlite({ database: durableDatabase(storage) })
  const tables = sqlTables(durableDb(storage))
  return { log, tables, close: () => tables.close() }
}
