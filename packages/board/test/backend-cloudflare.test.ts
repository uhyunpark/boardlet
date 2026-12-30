import { afterEach, describe, expect, it, vi } from 'vitest'
import { cloudflare, r2, type R2Files } from '../src/backend-cloudflare/index.ts'
import type { AlarmStorage } from '../src/scheduler/alarm.ts'
import { durableStorage } from './durable-storage.ts'
import { board } from './harness.ts'

const URL_ = 'http://board.test/api/board'

/** A bucket in memory, which reads as R2's does. */
function bucket() {
  const files = new Map<string, { data: Uint8Array; contentType: string | undefined }>()
  const binding: R2Files = {
    put: async (key, data, options) => void files.set(key, { data, contentType: options.httpMetadata.contentType }),
    get: async (key) => {
      const found = files.get(key)
      return found ? { body: new Response(found.data as Uint8Array<ArrayBuffer>).body!, httpMetadata: found.contentType === undefined ? {} : { contentType: found.contentType } } : null
    },
  }
  return { files, bucket: binding }
}

/** A board in an object on `storage`, as its constructor makes it. */
function object(storage: AlarmStorage) {
  const backend = cloudflare({ storage, blob: r2(bucket().bucket) })
  const served = board({ url: URL_, backend, authenticate: async () => ({ id: 'site:user:me', kind: 'person', handle: 'me' }) })
  return {
    alarm: () => backend.alarm(),
    call: async (method: string, path: string, body?: unknown) => {
      const response = await served.fetch(new Request(`${URL_}${path}`, { method, headers: { authorization: 'Bearer x', 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
      expect(response.status, await response.clone().text()).toBeLessThan(300)
      return (await response.json()) as Record<string, any>
    },
  }
}

afterEach(() => void vi.restoreAllMocks())

describe('a board in a Durable Object', () => {
  it('sends a scheduled message from an object nothing but its alarm woke', async () => {
    const durable = durableStorage()
    const first = object(durable.storage)
    durable.start(first.alarm)
    const due = Date.now() + 1_500
    await first.call('POST', '/schedules', { channel: 'dev', text: 'later', at: new Date(due).toISOString() })
    const second = object(durable.storage)
    durable.start(second.alarm)
    // The log, not the board: a request would wake it.
    const sent = () => durable.db.prepare("select created_at as at from board_messages where text_lower = 'later'").all() as { at: number }[]
    await vi.waitFor(() => expect(sent()).toHaveLength(1), { timeout: 6_000 })
    expect(sent()[0]!.at).toBeGreaterThanOrEqual(due)
    expect(sent()[0]!.at).toBeLessThan(due + 1_500)
  }, 10_000)

  it('keeps its timers when Cloudflare drops their alarm, from the next request on', async () => {
    const durable = durableStorage()
    await object(durable.storage).call('POST', '/schedules', { channel: 'dev', text: 'later', in: '1h' })
    const due = durable.alarm()
    expect(due).not.toBeNull()
    durable.drop()
    await object(durable.storage).call('GET', '/me')
    await vi.waitFor(() => expect(durable.alarm()).not.toBeNull())
  })

  it('tries again when an alarm finds the board broken, instead of losing every timer', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const durable = durableStorage()
    const broken = object({ ...durable.storage, sql: { exec: () => { throw new Error('disk I/O error') } } })
    await broken.alarm()
    expect(durable.alarm()).toBeGreaterThan(Date.now())
  })
})

describe('r2()', () => {
  it("keeps each file under its prefix, and gives it back as a stream with its type", async () => {
    const { files, bucket: binding } = bucket()
    const blob = r2(binding, { prefix: 'acme/' })
    await blob.put('a', new TextEncoder().encode('hello'), 'text/plain')
    expect([...files.keys()]).toEqual(['acme/a'])
    const found = await blob.get('a')
    expect(found?.contentType).toBe('text/plain')
    expect(found?.data).toBeInstanceOf(ReadableStream)
    expect(await new Response(found?.data as ReadableStream).text()).toBe('hello')
  })

  it('has null for a file that is not there, and bytes for one of no type', async () => {
    const { files, bucket: binding } = bucket()
    expect(await r2(binding).get('a')).toBeNull()
    files.set('a', { data: new Uint8Array(1), contentType: undefined })
    expect((await r2(binding).get('a'))?.contentType).toBe('application/octet-stream')
  })
})
