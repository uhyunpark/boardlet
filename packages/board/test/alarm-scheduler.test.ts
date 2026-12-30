import type { DrainableServer, SchedulerTask } from 'experimental-a2/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { alarmScheduler } from '../src/scheduler/alarm.ts'
import { durableStorage } from './durable-storage.ts'

const SECOND = 1_000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE

/** An object on `object`'s storage whose drains do `drain`, as one that just started. */
function start(object: ReturnType<typeof durableStorage>, drain: (session: string) => unknown, contract = 'board') {
  const scheduler = alarmScheduler(object.storage)
  scheduler.handler({ contract: { name: contract }, drain: async (session: string) => (await drain(session), { settled: true }) } as DrainableServer)
  object.start(() => scheduler.alarm())
  return scheduler
}
const drain = (sessionId: string, dueAt: number): SchedulerTask => ({ version: 1, kind: 'drain', contract: 'board', sessionId, dueAt })

describe("a Durable Object's alarm as a scheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-10-01T00:00:00Z') })
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  /** What ran, and how long after the test's start. */
  function log() {
    const began = Date.now()
    const ran: [session: string, at: number][] = []
    return { ran, note: (session: string) => void ran.push([session, Date.now() - began]) }
  }

  it('runs each task at its time, whatever order they were asked in, and then rests', async () => {
    const object = durableStorage()
    const { ran, note } = log()
    const scheduler = start(object, note)
    const now = Date.now()
    await Promise.all([scheduler.schedule(drain('late', now + 9 * SECOND)), scheduler.schedule(drain('soon', now + 3 * SECOND)), scheduler.schedule(drain('soon', now + 3 * SECOND)), scheduler.schedule(drain('past', now - SECOND))])
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(ran).toEqual([['past', 0], ['soon', 3 * SECOND], ['late', 9 * SECOND]])
    // Nothing is left to wake the object for.
    expect(object.alarm()).toBeNull()
    expect(object.rows()).toBe(0)
  })

  it('runs what an object that is gone left, with nothing but its alarm to wake the next', async () => {
    const object = durableStorage()
    const { ran, note } = log()
    await start(object, () => expect.unreachable()).schedule(drain('s', Date.now() + 5 * SECOND))
    start(object, note)
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(ran).toEqual([['s', 5 * SECOND]])
  })

  it('runs again a task its object died in the middle of', async () => {
    const object = durableStorage()
    const { ran, note } = log()
    await start(object, () => new Promise(() => {})).schedule(drain('s', Date.now()))
    await vi.advanceTimersByTimeAsync(5 * SECOND)
    start(object, note)
    await vi.advanceTimersByTimeAsync(10 * SECOND)
    expect(ran).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(ran).toHaveLength(1)
  })

  it('keeps an alarm set all through a run, so one Cloudflare gives up on is followed by another', async () => {
    const object = durableStorage()
    let set: number | null = null
    await start(object, () => void (set = object.alarm())).schedule(drain('s', Date.now()))
    await vi.advanceTimersByTimeAsync(0)
    expect(set).not.toBeNull()
  })

  it('is armed again by whatever wakes an object whose alarm was dropped', async () => {
    const object = durableStorage()
    const { ran, note } = log()
    await start(object, note).schedule(drain('s', Date.now() + SECOND))
    object.drop()
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(ran).toEqual([])
    await start(object, note).resume()
    await vi.advanceTimersByTimeAsync(0)
    expect(ran).toEqual([['s', MINUTE]])
  })

  it("doesn't put off an earlier alarm for a later task an object that just woke is given", async () => {
    const object = durableStorage()
    const { ran, note } = log()
    await start(object, note).schedule(drain('soon', Date.now() + 2 * SECOND))
    await start(object, note).schedule(drain('late', Date.now() + 5 * SECOND))
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(ran).toEqual([['soon', 2 * SECOND], ['late', 5 * SECOND]])
  })

  it('runs what comes due while another task runs on, asked for before or during', async () => {
    const object = durableStorage()
    const { ran, note } = log()
    const scheduler = start(object, async (session) => {
      note(session)
      if (session === 'long') await new Promise((resolve) => setTimeout(resolve, 5 * MINUTE))
    })
    const now = Date.now()
    await scheduler.schedule(drain('long', now))
    await scheduler.schedule(drain('before', now + 20 * SECOND))
    await vi.advanceTimersByTimeAsync(5 * SECOND)
    await scheduler.schedule(drain('during', now + 7 * SECOND))
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(ran).toEqual([['long', 0], ['during', 7 * SECOND], ['before', 20 * SECOND]])
  })

  it('leaves a task that runs past one alarm to the next, and starts it once', async () => {
    const object = durableStorage()
    const { ran, note } = log()
    await start(object, async (session) => {
      note(session)
      await new Promise((resolve) => setTimeout(resolve, 25 * MINUTE))
    }).schedule(drain('long', Date.now()))
    await vi.advanceTimersByTimeAsync(2 * HOUR)
    expect(ran).toEqual([['long', 0]])
    // No alarm ran to the 15 minutes where Cloudflare stops one.
    expect(Math.max(...object.fired.map((at, i) => (object.fired[i + 1] ?? at) - at))).toBeLessThan(15 * MINUTE)
    expect(object.alarm()).toBeNull()
  })

  it('runs a drain again when it was asked for while it ran', async () => {
    const object = durableStorage()
    const { ran, note } = log()
    const task = drain('s', Date.now())
    const scheduler = start(object, async (session) => {
      note(session)
      if (ran.length === 1) await scheduler.schedule(task)
    })
    await scheduler.schedule(task)
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(ran).toHaveLength(2)
  })

  it('works through a backlog', async () => {
    const object = durableStorage()
    const { ran, note } = log()
    const scheduler = start(object, async (session) => {
      note(session)
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    for (let i = 0; i < 230; i++) await scheduler.schedule(drain(`s${i}`, Date.now() + SECOND))
    await vi.advanceTimersByTimeAsync(3 * SECOND)
    expect(new Set(ran.map(([session]) => session)).size).toBe(230)
    expect(ran).toHaveLength(230)
    expect(object.rows()).toBe(0)
  })

  it('tries a task that fails less and less often, never drops it, and holds up no other', async () => {
    const object = durableStorage()
    const { ran, note } = log()
    const bad = start(object, note, 'another contract')
    await bad.schedule(drain('s', Date.now()))
    await vi.advanceTimersByTimeAsync(24 * HOUR)
    const tries = vi.mocked(console.error).mock.calls.length
    expect(tries).toBeGreaterThan(20)
    expect(tries).toBeLessThan(40)
    // The deploy that brings its contract back: it goes out within the hour.
    start(object, note)
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(ran).toHaveLength(1)
    expect(object.rows()).toBe(0)
  })

  it("keeps one task for a session whose drains keep failing, however many were asked for", async () => {
    const object = durableStorage()
    let broken = true
    let drained = 0
    const scheduler = start(object, () => {
      if (broken) throw new Error('the store is down')
      drained++
    })
    for (let i = 0; i < 60; i++) {
      await scheduler.schedule(drain('s', Date.now() + SECOND))
      await vi.advanceTimersByTimeAsync(2 * SECOND)
    }
    expect(object.rows()).toBe(1)
    broken = false
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(drained).toBe(1)
    expect(object.rows()).toBe(0)
  })
})
