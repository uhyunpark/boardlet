import { describe, expect, it, vi } from 'vitest'
import { withinLimits } from '../src/store/durable-limits.ts'
import { durableDatabase, durableSqlite } from '../src/store/durable-sqlite.ts'
import type { BoardEvent } from '../src/contract/events.ts'
import { durableStorage } from './durable-storage.ts'

const by = { actor: 'site:user:me', principal: 'site:user:me', profile: null }
const posted = (index: number, text: string, more: object = {}) =>
  ({ index, id: `p${index}`, type: 'message.posted', createdAt: new Date(Date.UTC(2026, 9, 1, 0, 0, index)).toISOString(), payload: { channel: 'dev', text, re: null, replyTo: null, thread: `p${index}`, labels: {}, noSync: false, by, origin: null, from: null, ...more } }) as unknown as BoardEvent

/** The same query, on SQLite with its own limits and with a Durable Object's. */
function both(sql: string, values: unknown[]) {
  const { db, storage } = durableStorage()
  db.exec("create table t (id integer primary key, k text); insert into t values (1, 'a'), (2, 'b?'), (3, 'c' || char(0) || 'd'), (4, 'c')")
  const plain = db.prepare(sql).all(...(values as never[]))
  return { plain, durable: durableDatabase(storage).prepare(sql).all(...values) }
}
const filler = (length: number) => Array.from({ length }, (_, i) => `none ${i}`)
const marks = (count: number) => Array.from({ length: count }, () => '?').join(', ')

describe("a statement over a Durable Object's limits", () => {
  it.each([
    ['a list of 500', `select id from t where k in (${marks(500)}) and id < ?`, [...filler(498), 'a', 'b?', 9], [1, 2]],
    ['a list with a NUL in it', `select id from t where id > ? and k not in (${marks(200)}) order by id`, [0, ...filler(198), 'c\u0000d', 'a'], [2, 4]],
    ['numbers in a list, beside a ? in a string', `select id from t where id in (${marks(150)}) and k <> 'b?' and k <> 'it''s ?'`, Array.from({ length: 150 }, (_, i) => i + 2), [3, 4]],
    ['parameters in no list', `select id from t where k = ? or ${Array.from({ length: 119 }, () => 'k = ?').join(' or ')}`, ['c\u0000d', ...filler(118), 'a'], [1, 3]],
  ])('finds what it would within them: %s', (_, sql, values, ids) => {
    const { plain, durable } = both(sql, values)
    expect(durable).toEqual(plain)
    expect(durable.map((row) => row.id)).toEqual(ids)
  })

  it('binds a number as a number and text as text', () => {
    const { storage, db } = durableStorage()
    db.exec('create table kinds (a, b, c) ')
    const values = Array.from({ length: 50 }, (_, i) => [i, `${i}`, null]).flat()
    durableDatabase(storage).prepare(`insert into kinds values ${Array.from({ length: 50 }, () => '(?, ?, ?)').join(', ')}`).run(...values)
    expect(db.prepare('select distinct a + 0 = a as a, typeof(b) as b, typeof(c) as c from kinds').all()).toEqual([{ a: 1, b: 'text', c: 'null' }])
    expect(db.prepare("select count(*) as n from kinds where typeof(a) in ('integer', 'real')").get()).toEqual({ n: 50 })
  })

  it('keeps rows inserted together that are over one value between them', () => {
    const { storage, db } = durableStorage()
    db.exec('create table texts (id, text)')
    const texts = Array.from({ length: 100 }, (_, i) => `${i}${'한'.repeat(10_000)}${i === 7 ? '\u0000end' : ''}`)
    const sql = `insert into texts values ${texts.map(() => '(?, ?)').join(', ')}`
    const values = texts.flatMap((text, i) => [i, text])
    for (const value of withinLimits(sql, values).values) expect(new TextEncoder().encode(value as string).byteLength).toBeLessThan(2_000_000)
    durableDatabase(storage).prepare(sql).run(...values)
    expect(db.prepare('select cast(text as blob) as text from texts order by id').all().map((row: any) => new TextDecoder().decode(row.text))).toEqual(texts)
  })

  it('refuses a value Cloudflare would, as the request that sent it asking too much', () => {
    expect(() => withinLimits('insert into a2_events (payload) values (?)', ['x'.repeat(1_100_000)])).toThrow(expect.objectContaining({ code: 'INVALID_PAYLOAD' }))
    // By its bytes: as many characters, of three each.
    expect(() => withinLimits('insert into a2_events (payload) values (?)', ['한'.repeat(400_000)])).toThrow(expect.objectContaining({ code: 'INVALID_PAYLOAD' }))
    expect(withinLimits('insert into a2_events (payload) values (?)', ['x'.repeat(400_000)]).values).toHaveLength(1)
  })

  it('says so when a snapshot is too big to keep', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => withinLimits('insert into a2_snapshots (state) values (?)', ['x'.repeat(2_000_000)])).toThrow()
    expect(error).toHaveBeenCalledOnce()
    error.mockRestore()
  })
})

describe("the store in a Durable Object's SQLite", () => {
  it('searches for text of any length, with the characters a pattern would read as its own', async () => {
    const { tables } = durableSqlite(durableStorage().storage)
    const long = `100% of a_b \\ ${'가나다'.repeat(30)}`
    await tables.apply(posted(1, `Before ${long} after`))
    await tables.apply(posted(2, `Before ${long.replace('_', 'x')} after`))
    const found = await tables.messages({ text: long }, { limit: 10 })
    expect(found.messages.map((message) => message.id)).toEqual([1])
  })

  it('reads and writes a message with more labels and mentions than a statement has parameters, and thousands at once', async () => {
    const { tables } = durableSqlite(durableStorage().storage)
    const labels = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`k${i}`, `v${i}`]))
    await tables.apply(posted(1, 'labels', { labels }))
    expect((await tables.messages({ labels: [{ key: 'k399', values: ['v399'] }] }, { limit: 10 })).messages.map((m) => m.labels)).toEqual([labels])
    for (let index = 2; index <= 300; index++) await tables.apply(posted(index, `${index}`))
    const ids = Array.from({ length: 5_000 }, (_, i) => i + 1)
    expect((await tables.messagesAt(ids, 250)).size).toBe(250)
    expect((await tables.channelsOf(ids)).size).toBe(300)
  })

  it('appends a batch of more events than a statement has parameters, once', async () => {
    const { log } = durableSqlite(durableStorage().storage)
    const events = Array.from({ length: 250 }, (_, i) => ({ type: 'x', payload: { i }, id: `e${i}` }))
    await log.append('s', events)
    const again = await log.append('s', events)
    expect(again.events.map((event) => event.index)).toEqual(Array.from({ length: 250 }, (_, i) => i + 1))
    expect(await log.read('s')).toHaveLength(250)
  })

  it('writes all of a batch or none', async () => {
    const { log } = durableSqlite(durableStorage().storage)
    await log.append('s', [{ type: 'x', payload: 1, id: 'one' }])
    await expect(log.append('s', [{ type: 'x', payload: 2, id: 'two' }, { type: 'x', payload: 'x'.repeat(1_100_000), id: 'big' }])).rejects.toMatchObject({ code: 'INVALID_PAYLOAD' })
    expect(await log.read('s')).toHaveLength(1)
  })
})
