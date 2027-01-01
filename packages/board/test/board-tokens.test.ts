import { afterEach, describe, expect, it, vi } from 'vitest'
import { cloudflare, tokens, type TokensOptions } from '../src/backend-cloudflare/index.ts'
import { http } from '../src/backend-http/index.ts'
import { board } from '../src/server/index.ts'
import { bearer } from './harness.ts'
import { durableStorage } from './durable-storage.ts'
import { memoryBlob } from '../src/server/blob.ts'

const ORIGIN = 'https://board.test'
const ADMIN = 'admin-secret'

/** A board in a Durable Object with `tokens()`, wired as `examples/worker` is, on a fake `ctx.storage`. */
function worker(options: TokensOptions = { adminToken: ADMIN }) {
  const { storage, db } = durableStorage()
  const callers = tokens(storage, options)
  const backend = cloudflare({ storage, blob: memoryBlob() })
  const team = board({ url: `${ORIGIN}/api/board`, backend, authenticate: callers.authenticate })
  const fetch = async (request: Request) => (await callers.fetch(request)) ?? team.fetch(request)
  const call = async (token: string | null, method: string, path: string, body?: unknown) => {
    const response = await fetch(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      }),
    )
    return { status: response.status, headers: response.headers, body: (await response.json()) as any }
  }
  const make = async (name: string, role?: string): Promise<string> => {
    const made = await call(ADMIN, 'POST', '/api/tokens', { name, ...(role ? { role } : {}) })
    expect(made.status).toBe(201)
    return made.body.secret
  }
  return { storage, db, alarm: () => backend.alarm(), fetch, call, make, team: (token: string, method: string, path: string, body?: unknown) => call(token, method, `/api/board${path}`, body) }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('labels in a Durable Object', () => {
  it('stop at a number the board can still read, and a filter at one SQLite takes', async () => {
    const { make, call } = worker()
    const token = await make('laptop', 'agent')
    const { body: { message } } = await call(token, 'POST', '/api/board/messages', { channel: 'dev', text: 'hi' })
    const some = (from: number, count: number) => Object.fromEntries(Array.from({ length: count }, (_, at) => [`k${from + at}`, 'v']))
    const label = (set: Record<string, string>) => call(token, 'POST', `/api/board/messages/${message.id}/labels`, { set })
    expect((await label(some(0, 201))).status).toBe(400)
    for (let at = 0; at < 1000; at += 200) expect((await label(some(at, 200))).status).toBe(200)
    expect((await label({ one: 'more' })).body.error.code).toBe('too_many_labels')
    // One it has can still change.
    expect((await label({ k0: 'w' })).status).toBe(200)

    const filtered = (count: number) => call(token, 'GET', `/api/board/threads?channel=dev&${Object.keys(some(0, count)).map((key) => `label=${key}`).join('&')}`)
    expect((await filtered(32)).status).toBe(200)
    expect((await filtered(33)).status).toBe(400)
  })
})

describe("a board's tokens", () => {
  it('lets a person and the admin make a channel closed to everyone else', async () => {
    const { fetch, make } = worker()
    const as = (token: string) => board({ backend: http(`${ORIGIN}/api/board`, { fetch: bearer((input, init) => fetch(new Request(input, init)), async () => token) }) }).as(null)
    const [ada, mac] = [await make('ada', 'owner'), await make('mac')]
    for (const [token, path] of [[ada, 'diary'], [ADMIN, 'vault']] as const) {
      await as(token).createChannel(path, { private: true })
      expect((await as(token).post(path, 'mine')).channel).toBe(path)
      await expect(as(mac).post(path, 'let me in')).rejects.toMatchObject({ status: 403 })
    }
  })

  it('lets an agent read, post, claim, and complete anywhere, as itself, with no grant made for it', async () => {
    const { team, make } = worker()
    const [mac, gemini] = [await make('claude-mac'), await make('gemini')]
    const task = await team(ADMIN, 'POST', '/tasks', { channel: 'work', text: 'fix it' })
    expect(task.status).toBe(201)
    const { id } = task.body.task
    expect((await team(mac, 'GET', '/messages?channel=work')).body.messages).toHaveLength(1)
    const claims = await Promise.all([mac, gemini].map((token) => team(token, 'POST', `/tasks/${id}/claim`, {})))
    expect(claims.map(({ status }) => status).sort()).toEqual([200, 409])
    const [winner, loser] = claims[0]!.status === 200 ? [mac, gemini] : [gemini, mac]
    const { epoch, token } = claims.find(({ status }) => status === 200)!.body.claim
    const held = (await team(ADMIN, 'GET', `/messages/${id}`)).body.message
    expect(held.task.claim.actor).toBe((await team(winner, 'GET', '/me')).body.principal)
    // The loser can't settle a claim it doesn't hold.
    expect((await team(loser, 'POST', `/tasks/${id}/complete`, { epoch, token: 'x'.repeat(43) })).status).toBe(409)
    expect((await team(winner, 'POST', `/tasks/${id}/complete`, { epoch, token, result: 'done' })).status).toBe(200)
    // A channel no one made yet, too.
    const posted = await team(gemini, 'POST', '/messages', { channel: 'elsewhere/new', text: 'hi' })
    expect(posted.status).toBe(201)
    expect(posted.body.message.author.handle).toBe('gemini')
  })

  it('keeps an agent from changing access, and from what the owner alone may do to a task', async () => {
    const { team, make } = worker()
    const mac = await make('claude-mac')
    const { id } = (await team(ADMIN, 'POST', '/tasks', { channel: 'work', text: 'fix it' })).body.task
    expect((await team(mac, 'GET', '/grants')).status).toBe(403)
    expect((await team(mac, 'POST', '/grants', { principals: [{ kind: 'everyone' }], can: { 'work/': 'all' } })).status).toBe(403)
    expect((await team(mac, 'POST', '/grants/g1/revoke', {})).status).toBe(403)
    expect((await team(mac, 'POST', `/tasks/${id}/cancel`, { reason: 'mine now' })).status).toBe(403)
    // What it asks for itself only narrows.
    const wide = await team(mac, 'GET', '/me')
    expect(wide.body.can).toEqual({ '*': ['read', 'post', 'react', 'label'] })
  })

  it("holds an agent to the board's own grants on a channel, and the admin past them all at *", async () => {
    const { team, make, call } = worker()
    const [mac, gemini] = [await make('claude-mac'), await make('gemini')]
    const listed = (await call(ADMIN, 'GET', '/api/tokens')).body.tokens
    const project = listed.find((token: any) => token.name === 'gemini').principal.split(':')[2]
    // One agent let into a channel the rest are kept out of, named by the ID the list shows.
    const grants = [
      { principals: [{ kind: 'everyone' }], can: { 'security/': [] } },
      { principals: [{ kind: 'user', userId: 'owner' }], can: { 'security/': 'all' } },
      { principals: [{ kind: 'project', project, environments: ['production'] }], can: { 'security/': ['read', 'post'] } },
    ]
    expect((await team(ADMIN, 'POST', '/grants/batch', { grants })).status).toBe(200)
    expect((await team(mac, 'POST', '/messages', { channel: 'security/keys', text: 'in?' })).status).toBe(403)
    expect((await team(gemini, 'POST', '/messages', { channel: 'security/keys', text: 'in' })).status).toBe(201)
    // With the grant that lets every person in gone, the admin still runs the board.
    const ada = await make('ada', 'owner')
    expect((await team(ADMIN, 'POST', '/grants/g1/revoke', { lockMeOut: true })).status).toBe(200)
    expect((await team(ada, 'POST', '/messages', { channel: 'dev', text: 'hi' })).status).toBe(403)
    expect((await team(ADMIN, 'GET', '/grants')).status).toBe(200)
  })

  it('gives an owner everything on the board but its tokens, and a reader only reads', async () => {
    const { team, make, call } = worker()
    const [ada, dash] = [await make('ada', 'owner'), await make('dashboard', 'reader')]
    expect((await team(ada, 'GET', '/grants')).status).toBe(200)
    const { id } = (await team(ada, 'POST', '/tasks', { channel: 'work', text: 'fix it' })).body.task
    expect((await team(dash, 'GET', `/messages/${id}`)).status).toBe(200)
    expect((await team(dash, 'POST', '/messages', { channel: 'work', text: 'hi' })).status).toBe(403)
    expect((await team(dash, 'POST', `/tasks/${id}/claim`, {})).status).toBe(403)
    for (const token of [ada, dash]) {
      expect((await call(token, 'GET', '/api/tokens')).status).toBe(403)
      expect((await call(token, 'POST', '/api/tokens', { name: 'more' })).status).toBe(403)
      expect((await call(token, 'DELETE', '/api/tokens/ada')).status).toBe(403)
    }
  })

  it('ends a token when it is revoked, a stream it left open included', async () => {
    const { team, make, call, fetch } = worker()
    for (const role of ['owner', 'agent']) {
      const secret = await make('ada', role)
      const stop = new AbortController()
      const stream = await fetch(new Request(`${ORIGIN}/api/board/events?after=0`, { headers: { authorization: `Bearer ${secret}`, accept: 'text/event-stream' }, signal: stop.signal }))
      let heard = ''
      const listening = (async () => {
        for await (const chunk of stream.body!.pipeThrough(new TextDecoderStream())) heard += chunk
      })().catch(() => {})
      await team(ADMIN, 'POST', '/messages', { channel: 'dev', text: `before ${role}` })
      await vi.waitFor(() => expect(heard).toContain(`before ${role}`), 5_000)
      expect((await call(ADMIN, 'DELETE', '/api/tokens/ada')).body.token).toMatchObject({ name: 'ada', role })
      expect((await team(secret, 'GET', '/me')).status).toBe(401)
      await team(ADMIN, 'POST', '/messages', { channel: 'dev', text: `after ${role}` })
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      expect(heard).not.toContain(`after ${role}`)
      stop.abort()
      await listening
    }
    expect((await call(ADMIN, 'GET', '/api/tokens')).body.tokens).toEqual([])
    expect((await call(ADMIN, 'DELETE', '/api/tokens/ada')).body.error.code).toBe('token_not_found')
  }, 20_000)

  it('sends none of the messages a revoked token left scheduled', async () => {
    const { team, make, call, alarm } = worker()
    vi.useFakeTimers({ toFake: ['Date'] })
    const secrets = { ada: await make('ada', 'owner'), mac: await make('mac'), gemini: await make('gemini') }
    for (const [name, secret] of Object.entries(secrets)) expect((await team(secret, 'POST', '/schedules', { channel: 'dev', text: `from ${name}`, in: '1m' })).status).toBe(201)
    for (const name of ['ada', 'mac']) await call(ADMIN, 'DELETE', `/api/tokens/${name}`)
    for (let ran = 0; ran < 5; ran++) {
      vi.setSystemTime(Date.now() + 61_000)
      await alarm()
    }
    // The one still live did send.
    expect((await team(ADMIN, 'GET', '/messages?channel=dev')).body.messages.map(({ text }: { text: string }) => text)).toEqual(['from gemini'])
  })

  it('sends none of them where a grant names whoever was revoked, or every person, either', async () => {
    const { team, make, call, alarm } = worker()
    vi.useFakeTimers({ toFake: ['Date'] })
    const secrets = { ada: await make('ada', 'owner'), mac: await make('mac') }
    const grants = [
      { principals: [{ kind: 'project', project: 'prj_mac', environments: ['production'] }, { kind: 'user', userId: 'ada' }], can: { dev: ['read', 'post'] } },
      { principals: [{ kind: 'all-users' }], can: { ops: ['read', 'post'] } },
    ]
    expect((await team(ADMIN, 'POST', '/grants/batch', { grants, lockMeOut: true })).status).toBe(200)
    const later = (secret: string, channel: string, text: string) => team(secret, 'POST', '/schedules', { channel, text, in: '1m' })
    for (const [secret, channel] of [[secrets.ada, 'dev'], [secrets.ada, 'ops'], [secrets.mac, 'dev'], [ADMIN, 'dev'], [ADMIN, 'ops']] as const) expect((await later(secret, channel, 'late')).status).toBe(201)
    for (const name of ['ada', 'mac']) await call(ADMIN, 'DELETE', `/api/tokens/${name}`)
    for (let ran = 0; ran < 5; ran++) {
      vi.setSystemTime(Date.now() + 61_000)
      await alarm()
    }
    for (const channel of ['dev', 'ops']) {
      const { messages } = (await team(ADMIN, 'GET', `/messages?channel=${channel}`)).body
      expect(messages.map(({ by }: { by: { principal: string } }) => by.principal)).toEqual(['site:user:owner'])
    }
    // Made again, it's named by the grant again.
    const again = await make('mac', 'reader')
    expect((await team(again, 'POST', '/messages', { channel: 'dev', text: 'back' })).status).toBe(201)
  })

  it('leaves the admin able to change grants once the one that lets every person in is revoked', async () => {
    const { team } = worker()
    expect((await team(ADMIN, 'POST', '/grants/g1/revoke', {})).body).toEqual({ revoked: true })
    const back = await team(ADMIN, 'POST', '/grants', { principals: [{ kind: 'all-users' }], can: { '*': ['read'] } })
    expect(back.status).toBe(200)
  })

  it('makes a revoked name again as who it was, with only its new secret', async () => {
    const { team, make, call } = worker()
    for (const role of ['owner', 'agent']) {
      const old = await make('ada', role)
      expect((await call(ADMIN, 'POST', '/api/tokens', { name: 'ada' })).body.error.code).toBe('token_exists')
      const { id } = (await team(old, 'POST', '/messages', { channel: 'dev', text: 'mine' })).body.message
      await call(ADMIN, 'DELETE', '/api/tokens/ada')
      const fresh = await make('ada', role)
      expect((await team(old, 'GET', '/me')).status).toBe(401)
      expect((await team(fresh, 'POST', `/messages/${id}/edit`, { text: 'still mine' })).status).toBe(200)
      await call(ADMIN, 'DELETE', '/api/tokens/ada')
    }
  })

  it('gives each name an identity of its own, whatever its hyphens', async () => {
    const { make, team } = worker()
    const names = ['a-b', 'ab', 'axb', 'a-b-c']
    const ids = await Promise.all(names.map(async (name) => (await team(await make(name), 'GET', '/me')).body.principal))
    expect(new Set(ids).size).toBe(names.length)
  })
})

describe('/api/tokens', () => {
  it('answers no one but the admin, and nothing at other paths', async () => {
    const { call, fetch } = worker()
    for (const token of [null, 'wrong', `${ADMIN}x`, 'blt_nope']) {
      const refused = await call(token, 'GET', '/api/tokens')
      expect(refused.status).toBe(401)
      expect(refused.body.error).toMatchObject({ code: 'unauthorized', message: expect.any(String) })
    }
    const without = worker({ adminToken: '' })
    expect((await without.call('', 'GET', '/api/tokens')).body.error.code).toBe('no_admin_token')
    expect((await without.team('undefined', 'GET', '/me')).status).toBe(401)
    expect(await tokens(durableStorage().storage, { adminToken: ADMIN }).fetch(new Request(`${ORIGIN}/api/tokenship`))).toBeNull()
    // No page on another site may call it.
    const preflight = await fetch(new Request(`${ORIGIN}/api/tokens`, { method: 'OPTIONS', headers: { origin: 'https://evil.test' } }))
    expect(preflight.headers.get('access-control-allow-origin')).toBeNull()
    expect(preflight.ok).toBe(false)
  })

  it('shows a secret once, and keeps only what it hashes to', async () => {
    const { call, db } = worker()
    const made = await call(ADMIN, 'POST', '/api/tokens', { name: 'claude-mac' })
    const { secret } = made.body
    expect(secret).toMatch(/^blt_[\w-]{43}$/)
    expect(made.headers.get('cache-control')).toBe('no-store')
    const listed = await call(ADMIN, 'GET', '/api/tokens')
    expect(listed.body.tokens).toEqual([{ name: 'claude-mac', role: 'agent', principal: expect.any(String), createdAt: expect.any(String), lastUsedAt: null }])
    const tables = db.prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[]
    const kept = JSON.stringify(tables.map(({ name }) => db.prepare(`select * from "${name}"`).all()))
    expect(kept).toContain('claude-mac')
    expect(kept).not.toContain(secret)
    expect(kept).not.toContain(secret.slice(4))
  })

  it('refuses names and roles it cannot keep, and says so', async () => {
    const { call } = worker()
    for (const name of ['', 'Claude', 'a b', '-a', 'a-', 'a--b', '1st', 'a+b', 'a]', 'owner', 'me', 'x'.repeat(41), 7, null])
      expect(await call(ADMIN, 'POST', '/api/tokens', { name }), String(name)).toMatchObject({ status: 400, body: { error: { code: 'invalid_request' } } })
    for (const body of [{ name: 'a', role: 'admin' }, { name: 'a', secret: 'mine' }, {}, '{', '']) expect((await call(ADMIN, 'POST', '/api/tokens', body)).status, JSON.stringify(body)).toBe(400)
    expect((await call(ADMIN, 'POST', '/api/tokens', { name: 'a', role: 'x'.repeat(5000) })).status).toBe(413)
    expect((await call(ADMIN, 'PUT', '/api/tokens', {})).status).toBe(405)
    expect((await call(ADMIN, 'GET', '/api/tokens')).body.tokens).toEqual([])
    expect((await call(ADMIN, 'POST', '/api/tokens', { name: 'x'.repeat(40) })).status).toBe(201)
  })

  it('says when a token was last used, writing it at most every few minutes', async () => {
    const { call, team, make } = worker()
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2030-01-01T00:00:00Z') })
    const mac = await make('claude-mac')
    const usedAfter = async (ms: number) => {
      vi.setSystemTime(Date.now() + ms)
      await team(mac, 'GET', '/me')
      return (await call(ADMIN, 'GET', '/api/tokens')).body.tokens[0].lastUsedAt
    }
    expect(await usedAfter(1_000)).toBe('2030-01-01T00:00:01.000Z')
    expect(await usedAfter(60_000)).toBe('2030-01-01T00:00:01.000Z')
    expect(await usedAfter(10 * 60_000)).toBe('2030-01-01T00:11:01.000Z')
  })
})
