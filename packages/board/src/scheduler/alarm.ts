import { deliverSchedulerAppend, deliverSchedulerClear, type A2Scheduler, type DrainableServer, type SchedulerTask } from 'experimental-a2/server'
import type { DurableStorage } from '../store/durable-sqlite.ts'

/** What the scheduler needs of a Durable Object's `ctx.storage`: its SQLite, and its one alarm. */
export type AlarmStorage = DurableStorage & {
  getAlarm(): Promise<number | null>
  setAlarm(at: number): Promise<void>
  deleteAlarm(): Promise<void>
}

/** A scheduler on a Durable Object's alarm. */
export type AlarmScheduler = A2Scheduler & {
  /** Runs what's due, and arms the alarm for the rest: the object's own `alarm()` calls it. */
  alarm(): Promise<void>
  /** Arms the alarm for what's pending, on an object something else woke: Cloudflare drops an alarm that kept failing. */
  resume(): Promise<void>
}

const HOUR = 3_600_000
/**
 * How long a task that failed waits before it runs again: doubling from a second to an hour, and
 * never given up. A scheduled message whose code was missing goes out once a deploy brings it back.
 */
const retryIn = (failures: number) => Math.min(HOUR, 1_000 * 2 ** Math.min(failures - 1, 12))
/** Tasks that run at once: the rest wait for one to finish. */
const CONCURRENT = 50
/** How long an alarm stays with tasks that run on. Cloudflare stops it at 15 minutes, so the next one picks them up. */
const STAY = 10 * 60_000
/** How soon an alarm that never finished is followed by another, and how late one is before it counts as lost. */
const RECOVER = 10_000

/**
 * A board's timers in its Durable Object: each task is a row, and the object's alarm is set for the
 * earliest. They outlive the object's memory, so a scheduled message or a lease that runs out
 * happens on time with no request to wake the board. A row goes only once its task ran, so one cut
 * short runs again: each is safe to. The object must not set alarms of its own.
 */
export function alarmScheduler(storage: AlarmStorage): AlarmScheduler {
  storage.sql.exec(`create table if not exists board_timers (
    key text primary key, due_at integer not null, failures integer not null default 0, task text not null) strict`)
  storage.sql.exec('create index if not exists board_timers_due on board_timers (due_at)')
  let servers: readonly DrainableServer[] = []
  const running = new Map<string, Promise<void>>()
  /** Drains asked for again while they ran: what they were asked for may have come too late for that run. */
  const again = new Set<string>()
  /** What the object's alarm is set for, as far as this instance knows. */
  let armed: number | null = null
  /** Wakes the alarm that's waiting on running tasks: only one runs at a time, so it takes what's due meanwhile too. */
  let wake: (() => void) | null = null

  async function set(at: number) {
    armed = at
    try {
      await storage.setAlarm(at)
    } catch (error) {
      armed = null
      throw error
    }
  }
  /** When the alarm is next needed, or null: for the earliest task, and soon while any runs, should this instance die. */
  function needed(): number | null {
    const rows = storage.sql.exec('select key, due_at from board_timers order by due_at limit ?', running.size + 1).toArray()
    const next = rows.find((row) => !running.has(String(row.key)))
    const times = [...(next ? [Math.max(Number(next.due_at), Date.now())] : []), ...(running.size > 0 ? [Date.now() + RECOVER] : [])]
    return times.length === 0 ? null : Math.min(...times)
  }
  async function arm() {
    if (armed === null) {
      const stored = await storage.getAlarm()
      armed ??= stored
    }
    // Decided and set in one step: an await between would let an older, later time win.
    const next = needed()
    if (next !== null && (armed === null || armed > next || armed < Date.now() - RECOVER)) await set(next)
  }

  async function deliver(task: SchedulerTask) {
    const server = servers.find((candidate) => candidate.contract.name === task.contract)
    if (!server) throw new Error(`no server for contract ${task.contract}`)
    if (task.kind === 'drain') await server.drain(task.sessionId)
    else if (task.kind === 'append') await deliverSchedulerAppend(server, task)
    else await deliverSchedulerClear(server, task)
  }
  async function run(key: string, failures: number, stored: string) {
    let retry = key
    try {
      const task = JSON.parse(stored) as SchedulerTask
      // Every write asks for a drain, a second apart: those of one session that fail retry as one, so they don't pile up.
      if (task.kind === 'drain') retry = `retry\u001f${task.contract}\u001f${task.sessionId}`
      await deliver(task)
      if (!again.delete(key)) storage.sql.exec('delete from board_timers where key = ?', key)
    } catch (error) {
      again.delete(key)
      const wait = retryIn(failures + 1)
      console.error(`[board] a timer failed ${failures + 1} times, and runs again in ${wait / 1000}s:`, error)
      storage.transactionSync(() => {
        storage.sql.exec('delete from board_timers where key = ?', key)
        storage.sql.exec(
          'insert into board_timers (key, due_at, failures, task) values (?, ?, ?, ?) on conflict (key) do nothing',
          retry, Date.now() + wait, failures + 1, stored,
        )
      })
    }
  }
  function startDue() {
    const due = storage.sql.exec('select key, failures, task from board_timers where due_at <= ? order by due_at limit ?', Date.now(), CONCURRENT + running.size).toArray()
    for (const row of due) {
      const key = String(row.key)
      if (running.size >= CONCURRENT) return
      if (running.has(key)) continue
      running.set(
        key,
        // A turn later, so what it asks for as it starts finds it running.
        Promise.resolve()
          .then(() => run(key, Number(row.failures), String(row.task)))
          // Its row is still there, so it runs again: not at once, or a storage that refuses writes would have it spin.
          .catch((error) => {
            console.error('[board] a timer ran, and its row could not be written:', error)
            return new Promise<void>((resolve) => setTimeout(resolve, RECOVER))
          })
          .finally(() => {
            running.delete(key)
            wake?.()
          }),
      )
    }
  }

  return {
    async schedule(task) {
      const key = task.kind === 'drain' ? `drain\u001f${task.contract}\u001f${task.sessionId}\u001f${task.dueAt}` : task.id
      if (task.kind === 'drain' && running.has(key)) again.add(key)
      // The same task asked for twice runs once.
      storage.sql.exec('insert into board_timers (key, due_at, task) values (?, ?, ?) on conflict (key) do nothing', key, Math.ceil(task.dueAt), JSON.stringify(task))
      wake?.()
      await arm()
    },
    handler(...mounted) {
      servers = mounted
      // Nothing calls it over HTTP: the alarm delivers.
      return async () => new Response(null, { status: 204 })
    },
    resume: arm,
    async alarm() {
      const until = Date.now() + STAY
      // The alarm that fired is spent, and Cloudflare tries one that dies only a few times: another follows whatever happens to this one.
      await set(Date.now() + RECOVER)
      for (;;) {
        const woken = new Promise<void>((resolve) => (wake = resolve))
        startDue()
        if (running.size === 0 || Date.now() >= until) break
        // With no room for another, only one that finishes makes a difference.
        const next = running.size < CONCURRENT ? Math.min(needed()!, until) : until
        const timer = setTimeout(() => wake?.(), next - Date.now())
        await woken
        clearTimeout(timer)
      }
      wake = null
      const next = needed()
      if (next !== null) return set(next)
      armed = null
      await storage.deleteAlarm()
    },
  }
}
