// A board in a Durable Object, which `backend-cloudflare` exports: on the board's log and its
// engine, as `local()` is, with its log and tables in the object's SQLite and its timers on its alarm.
import { a2 } from './a2.ts'
import type { Backend, BoardBinding, Caller, ProtocolMethods } from './backend.ts'
import type { BlobStore } from './blob.ts'
import { METHODS } from './routing.ts'
import { alarmScheduler, type AlarmScheduler, type AlarmStorage } from '../scheduler/alarm.ts'
import { durableSqlite } from '../store/durable-sqlite.ts'
import { tokenGrants, untilRevoked } from '../tokens/store.ts'
import type { StoredGrant } from './auth.ts'
import { unauthorized } from './errors.ts'

export type CloudflareOptions = {
  /** The Durable Object's `ctx.storage`. Its class must be listed in `new_sqlite_classes`. */
  storage: AlarmStorage
  /** Where attachments' bytes live: `r2(env.FILES)`, or any `BlobStore`. */
  blob: BlobStore
}

/** A board in a Durable Object. Call `alarm()` from the object's `alarm()`. */
export type CloudflareBackend = Backend & { alarm(): Promise<void> }

/** A board in one Durable Object: one object is one board, whatever `board({ name })` says. */
export function cloudflare(options: CloudflareOptions): CloudflareBackend {
  let binding: BoardBinding | null = null
  let opened: { backend: ReturnType<typeof a2>; scheduler: AlarmScheduler } | null = null

  /** The board, opened on its first use: binding does no I/O. */
  function open() {
    if (!binding) throw new Error("cloudflare: this backend isn't serving a board yet: pass it to board({ backend })")
    if (opened) return opened
    const scheduler = alarmScheduler(options.storage)
    const backend = a2({ store: durableSqlite(options.storage), scheduler, blob: options.blob })
    backend.bind(binding)
    return (opened = { backend, scheduler })
  }

  const methods = Object.fromEntries(
    METHODS.map((name) => [
      name,
      async (caller: Caller, input: { wait?: number } | undefined, signal: AbortSignal) => {
        const method = open().backend[name] as (...args: unknown[]) => unknown
        if (!input?.wait || !('identity' in caller)) return method(caller, input, signal)
        const revoked = untilRevoked(options.storage, caller.identity.principal.id)
        const answer = await method(caller, input, AbortSignal.any([signal, revoked]))
        if (revoked.aborted) throw unauthorized('this token was revoked')
        return answer
      },
    ]),
  ) as unknown as ProtocolMethods

  return {
    ...methods,
    routes: [],
    keeps: true,
    trust: {
      // Added to the array the engine answered, which `decided` knows it by.
      async grants() {
        const grants = (await open().backend.trust.grants()) as StoredGrant[]
        grants.push(...tokenGrants(options.storage))
        return grants
      },
      decided: (access, grants) => open().backend.trust.decided(access, grants),
    },
    bind(given) {
      if (binding) throw new Error('cloudflare: this backend already serves a board: create one cloudflare() per board()')
      binding = given
    },
    async alarm() {
      const { backend, scheduler } = open()
      // Asks the engine for its servers first, on an object an alarm woke: they mount on the scheduler.
      await backend.scheduler(new Request('http://board/alarm', { method: 'POST' }))
      await scheduler.alarm()
    },
  }
}
