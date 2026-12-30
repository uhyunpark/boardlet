import { deliverSchedulerAppend, deliverSchedulerClear, type A2Scheduler, type DrainableServer, type SchedulerTask } from 'experimental-a2/server'
import type { DurableStorage } from '../store/durable-sqlite.ts'

/** What the scheduler needs of a Durable Object's `ctx.storage`: its SQLite, and its one alarm. */
export type AlarmStorage = DurableStorage & {
  getAlarm(): Promise<number | null>
  setAlarm(at: number): Promise<void>
}

/** A scheduler on a Durable Object's alarm: call `alarm()` from the object's own `alarm()`. */
export type AlarmScheduler = A2Scheduler & { alarm(): Promise<void> }

/** How long a task that failed waits before it runs again: doubling from a second, a minute at most. */
const retryIn = (failures: number) => Math.min(60_000, 1_000 * 2 ** Math.min(failures - 1, 6))
/** Tasks one alarm runs, so a long backlog doesn't outlast the invocation: the next alarm takes the rest. */
const BATCH = 50

/**
 * A board's timers in its Durable Object: each task is a row, and the object's alarm is set for the
 * earliest. They outlive the object's memory, so a scheduled message or a lease that runs out
 * happens on time with no request to wake the board. The object must not set alarms of its own.
 */
export function alarmScheduler(storage: AlarmStorage): AlarmScheduler {
  storage.sql.exec(`create table if not exists board_timers (
    key text primary key, due_at integer not null, failures integer not null default 0, task text not null) strict`)
  storage.sql.exec('create index if not exists board_timers_due on board_timers (due_at)')
  let servers: readonly DrainableServer[] = []

  const earliest = () => {
    const at = storage.sql.exec('select min(due_at) as at from board_timers').toArray()[0]!.at
    return at === null ? null : Number(at)
  }
  async function arm() {
    const next = earliest()
    if (next === null) return
    const set = await storage.getAlarm()
    if (set === null || set > next) await storage.setAlarm(Math.max(next, Date.now()))
  }
  async function run(task: SchedulerTask) {
    const server = servers.find((candidate) => candidate.contract.name === task.contract)
    if (!server) throw new Error(`no server for contract ${task.contract}`)
    if (task.kind === 'drain') await server.drain(task.sessionId)
    else if (task.kind === 'append') await deliverSchedulerAppend(server, task)
    else await deliverSchedulerClear(server, task)
  }

  return {
    async schedule(task) {
      const key = task.kind === 'drain' ? `drain\u001f${task.contract}\u001f${task.sessionId}\u001f${task.dueAt}` : task.id
      // The same task asked for twice runs once.
      storage.sql.exec('insert into board_timers (key, due_at, task) values (?, ?, ?) on conflict (key) do nothing', key, task.dueAt, JSON.stringify(task))
      await arm()
    },
    handler(...mounted) {
      servers = mounted
      // Nothing calls it over HTTP: the alarm delivers.
      return async () => new Response(null, { status: 204 })
    },
    async alarm() {
      const due = storage.sql.exec('select key, failures, task from board_timers where due_at <= ? order by due_at limit ?', Date.now(), BATCH).toArray()
      for (const row of due) {
        try {
          await run(JSON.parse(String(row.task)) as SchedulerTask)
          storage.sql.exec('delete from board_timers where key = ?', row.key)
        } catch (error) {
          const failures = Number(row.failures) + 1
          console.error('[board] a timer failed, and runs again:', error)
          storage.sql.exec('update board_timers set failures = ?, due_at = ? where key = ?', failures, Date.now() + retryIn(failures), row.key)
        }
      }
      await arm()
    },
  }
}
