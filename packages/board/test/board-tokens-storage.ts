import { DatabaseSync } from 'node:sqlite'
import type { AlarmStorage } from '../src/scheduler/alarm.ts'

/** A Durable Object's `ctx.storage`, over a SQLite of its own in memory: what runs a board as `cloudflare()` does, in Node. */
export function durableStorage(): AlarmStorage & { db: DatabaseSync } {
  const db = new DatabaseSync(':memory:')
  let depth = 0
  let alarm: number | null = null
  return {
    db,
    sql: {
      exec(query, ...values) {
        // Node prepares one statement at a time, and `exec` in an object runs them all.
        if (values.length === 0 && !/^\s*(select|with|insert|update|delete)\b/i.test(query)) {
          db.exec(query)
          return { toArray: () => [] }
        }
        const rows = db.prepare(query).all(...(values as never[])) as Record<string, unknown>[]
        return { toArray: () => rows }
      },
    },
    transactionSync(body) {
      const name = `s${depth++}`
      db.exec(`savepoint ${name}`)
      try {
        const result = body()
        db.exec(`release ${name}`)
        return result
      } catch (error) {
        db.exec(`rollback to ${name}; release ${name}`)
        throw error
      } finally {
        depth--
      }
    },
    getAlarm: async () => alarm,
    setAlarm: async (at) => void (alarm = at),
  }
}
