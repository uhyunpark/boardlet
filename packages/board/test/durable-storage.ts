import { DatabaseSync } from 'node:sqlite'
import type { AlarmStorage } from '../src/scheduler/alarm.ts'

/**
 * A Durable Object's `ctx.storage` over `node:sqlite`, refusing what Cloudflare refuses, as measured
 * in workerd: over 100 bound parameters, a `like` pattern over 50 bytes, a statement over 100 KB, and
 * a value over 2 MB (which `wrangler dev` lets by, and Cloudflare documents). Its alarm fires as
 * Cloudflare's does: one handler at a time, spent once it fires, and dropped after six retries.
 */
export function durableStorage() {
  const db = new DatabaseSync(':memory:')
  let depth = 0
  let alarm: number | null = null
  let handler: (() => Promise<void>) | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let firing = false
  let retries = 0
  const fired: number[] = []

  function wait() {
    clearTimeout(timer)
    if (alarm === null || !handler || firing) return
    timer = setTimeout(async () => {
      const run = handler!
      alarm = null
      firing = true
      fired.push(Date.now())
      try {
        await run()
        retries = 0
      } catch {
        if (alarm === null && retries < 6) alarm = Date.now() + 2_000 * 2 ** retries++
      }
      // An object that's gone took its run with it.
      if (run !== handler) return
      firing = false
      wait()
    }, Math.max(0, alarm - Date.now()))
  }

  const storage: AlarmStorage = {
    sql: {
      exec(query, ...values) {
        if (values.length > 100) throw new Error('too many SQL variables: SQLITE_ERROR')
        if (Buffer.byteLength(query) > 100_000) throw new Error('statement too long: SQLITE_TOOBIG')
        for (const value of values) {
          if (typeof value === 'bigint' || typeof value === 'boolean') throw new Error(`cannot bind a ${typeof value}`)
          if (typeof value === 'string' && Buffer.byteLength(value) > 2_000_000) throw new Error('string or blob too big: SQLITE_TOOBIG')
          if (/\blike \?/i.test(query) && typeof value === 'string' && value.includes('%') && Buffer.byteLength(value) > 50) throw new Error('LIKE or GLOB pattern too complex: SQLITE_ERROR')
        }
        if (values.length === 0 && /;\s*\S/.test(query)) {
          db.exec(query)
          return { toArray: () => [] }
        }
        const rows = db.prepare(query).all(...(values as never[])) as Record<string, unknown>[]
        return { toArray: () => rows }
      },
    },
    transactionSync(body) {
      const name = `nested_${depth++}`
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
    async setAlarm(at) {
      alarm = at
      wait()
    },
    async deleteAlarm() {
      alarm = null
      wait()
    },
  }
  return {
    storage,
    /** An object starts here, whose `alarm()` is `run`; the one before is gone, and an alarm of its cut short comes again. */
    start(run: () => Promise<void>) {
      if (firing) alarm ??= Date.now()
      firing = false
      handler = run
      wait()
    },
    /** What the alarm is set for. */
    alarm: () => alarm,
    /** Cloudflare gave up on the alarm. */
    drop() {
      alarm = null
      wait()
    },
    /** When each alarm fired. */
    fired,
    rows: () => Number((db.prepare('select count(*) as n from board_timers').get() as { n: number }).n),
    db,
  }
}
