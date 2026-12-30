import { describe, expect, it } from 'vitest'
import { cloudflare, tokens } from '../src/backend-cloudflare/index.ts'
import { mcp } from '../src/mcp/index.ts'
import { memoryBlob } from '../src/server/blob.ts'
import { board } from '../src/server/index.ts'
import { web } from '../src/worker/web.ts'
import { durableStorage } from './durable-storage.ts'

const ADMIN = 'admin-secret'

/** A board and its page, wired as `BoardObject` is, on a fake `ctx.storage`. */
function site(origin = 'https://board.test') {
  const { storage } = durableStorage()
  const callers = tokens(storage, { adminToken: ADMIN })
  const url = `${origin}/api/board`
  const team = board({ url, backend: cloudflare({ storage, blob: memoryBlob() }), authenticate: callers.authenticate }).fetch
  const page = web({ url, fetch: team })
  const manage = async (method: string, path: string, body?: object) =>
    (await callers.fetch(new Request(`${origin}/api/tokens${path}`, { method, headers: { authorization: `Bearer ${ADMIN}` }, ...(body ? { body: JSON.stringify(body) } : {}) })))!.json() as Promise<any>
  const send = (path: string, { headers = {}, ...init }: { method?: string; headers?: Record<string, string>; body?: BodyInit } = {}, at = origin) => page(new Request(`${at}${path}`, { redirect: 'manual', ...init, headers }))
  const login = (token: string, headers: Record<string, string> = { origin }) => send('/login', { method: 'POST', headers, body: new URLSearchParams({ token }) })
  /** What the page's own script sends, signed in with `cookie`. */
  const own = (cookie: string) => ({ cookie, 'x-inspect-token': 'page', 'sec-fetch-site': 'same-origin', origin })
  return {
    team, send, login, own,
    make: async (name: string, role = 'agent') => (await manage('POST', '', { name, role })).secret as string,
    revoke: (name: string) => manage('DELETE', `/${name}`),
    signIn: async (token: string) => (await login(token)).headers.get('set-cookie')!.split(';')[0]!,
  }
}

/** A body that says when it's read, and has `bytes` to give. */
function counted(bytes: number) {
  const read = { bytes: 0 }
  const chunk = new Uint8Array(16 * 1024).fill(97)
  const body = new ReadableStream<Uint8Array>({
    pull(stream) {
      if (read.bytes >= bytes) return stream.close()
      read.bytes += chunk.byteLength
      stream.enqueue(chunk)
    },
  })
  return { read, body }
}

describe("the board's page on a Worker", () => {
  it('signs in with a token the board knows, kept where no script and no other site reaches it', async () => {
    const { send, login, make, signIn } = site()
    const token = await make('mac')
    const signedOut = await send('/')
    expect([signedOut.status, signedOut.headers.get('location')]).toEqual([303, '/login'])
    const answer = await login(token)
    expect([answer.status, answer.headers.get('location')]).toEqual([303, '/'])
    const [pair, ...flags] = answer.headers.get('set-cookie')!.split('; ')
    expect(pair).toBe(`__Host-board=${token}`)
    expect(flags).toEqual(expect.arrayContaining(['Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax']))
    expect(flags.some((flag) => flag.startsWith('Domain'))).toBe(false)
    const page = await send('/', { headers: { cookie: await signIn(token) } })
    expect(page.status).toBe(200)
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(await page.text()).not.toContain(token)
  })

  it('opens the link someone followed once they sign in, and no other site', async () => {
    const { send, make } = site()
    const token = await make('mac')
    const asked = await send('/c/work/12?at=13&x="><b>')
    expect(asked.status).toBe(303)
    const form = asked.headers.get('location')!
    expect(form).toMatch(/^\/login\?next=/)
    const page = await (await send(form)).text()
    expect(page).not.toContain('"><b>')
    const hidden = /name="next" value="([^"]*)"/.exec(page)![1]!.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    const into = async (next: string, secret = token) => await send('/login', { method: 'POST', headers: { origin: 'https://board.test' }, body: new URLSearchParams({ token: secret, next }) })
    const opened = (await into(hidden)).headers.get('location')!
    expect(new URL(opened, 'https://board.test').searchParams.get('at')).toBe('13')
    expect(opened).toMatch(/^\/c\/work\/12\?/)
    // A token mistyped keeps the link.
    expect(await (await into(hidden, 'nope')).text()).toContain('name="next"')
    for (const next of ['https://evil.test/', '//evil.test', '/\\evil.test', '/x/..//evil.test', '/\t/evil.test', 'javascript:alert(1)', '/login', '/logout', '/board/me', `/${'x'.repeat(2000)}`])
      expect([next, (await into(next)).headers.get('location')]).toEqual([next, '/'])
  })

  it('sets no cookie for a token the board does not know, or one no header could carry', async () => {
    const { login } = site()
    for (const token of ['blt_nope', '', 'a\r\nb', 'é', 'x'.repeat(513)]) {
      const answer = await login(token)
      expect([token, answer.status, answer.headers.get('set-cookie')]).toEqual([token, 401, null])
    }
  })

  it("takes a sign-in and a sign-out from its own page only", async () => {
    const { send, login, make } = site()
    const token = await make('mac')
    for (const headers of [{}, { origin: 'https://evil.test' }, { origin: 'null' }, { origin: 'http://board.test' }] as Record<string, string>[]) {
      const [into, out] = [await login(token, headers), await send('/logout', { method: 'POST', headers })]
      expect([into.status, into.headers.get('set-cookie'), out.status, out.headers.get('set-cookie')]).toEqual([403, null, 403, null])
    }
    const out = await send('/logout', { method: 'POST', headers: { origin: 'https://board.test' } })
    expect(out.headers.get('set-cookie')).toMatch(/^__Host-board=; .*Max-Age=0/)
  })

  it('reads no more of a sign-in than a token takes', async () => {
    const { send } = site()
    const { read, body } = counted(8 * 1024 * 1024)
    const answer = await send('/login', { method: 'POST', headers: { origin: 'https://board.test', 'content-type': 'application/x-www-form-urlencoded' }, body, duplex: 'half' } as never)
    expect(answer.status).toBe(401)
    expect(read.bytes).toBeLessThan(256 * 1024)
  })

  it("carries the page's reads and writes as whoever is signed in", async () => {
    const { send, own, make, signIn } = site()
    const headers = own(await signIn(await make('mac')))
    const posted = await send('/board/messages', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ channel: 'work', text: 'hi' }) })
    expect(posted.status).toBe(201)
    expect(((await posted.json()) as any).message.author.handle).toBe('mac')
    const { messages } = (await (await send('/board/messages?channel=work', { headers })).json()) as any
    expect(messages.map(({ text }: { text: string }) => text)).toEqual(['hi'])
  })

  it('refuses a proxied request another site could have a browser send', async () => {
    const { send, own, make, signIn } = site()
    const headers = own(await signIn(await make('mac')))
    const { 'x-inspect-token': _, ...bare } = headers
    const { origin: __, ...unsaid } = headers
    const post = (sent: Record<string, string>) => send('/board/messages', { method: 'POST', headers: { ...sent, 'content-type': 'application/json' }, body: JSON.stringify({ channel: 'work', text: 'csrf' }) })
    expect((await send('/board/me', { headers: bare })).status).toBe(403)
    expect((await send('/board/me', { headers: { ...headers, 'sec-fetch-site': 'same-site' } })).status).toBe(403)
    for (const sent of [bare, unsaid, { ...headers, origin: 'https://evil.test' }]) expect((await post(sent)).status).toBe(403)
    const { messages } = (await (await send('/board/messages?channel=work', { headers })).json()) as any
    expect(messages).toEqual([])
  })

  it('serves an attached page neither to a visit nor with headers of its own', async () => {
    const { send, own, make, signIn } = site()
    const cookie = await signIn(await make('mac'))
    const up = await send('/board/attachments', { method: 'POST', headers: { ...own(cookie), 'content-type': 'text/html', 'x-board-filename': 'x.html' }, body: '<script>alert(1)</script>' })
    const { id } = ((await up.json()) as any).attachment
    const visited = await send(`/board/attachments/${id}`, { headers: { cookie, 'sec-fetch-site': 'none' } })
    expect([visited.status, visited.headers.get('content-type')]).toEqual([403, 'application/json'])
    const fetched = await send(`/board/attachments/${id}`, { headers: own(cookie) })
    expect([fetched.status, fetched.headers.get('x-content-type-options'), fetched.headers.get('cache-control')]).toEqual([200, 'nosniff', 'no-store'])
  })

  it("reaches nothing but the board's API through the proxy", async () => {
    const { send, own, signIn } = site()
    const headers = own(await signIn(ADMIN))
    for (const path of ['/board/..%2ftokens', '/board/%5c..%5ctokens', '/board/x%2f..%2f..%2ftokens']) expect([path, (await send(path, { headers })).status]).toEqual([path, 400])
  })

  it('signs a browser out once its token is revoked', async () => {
    const { send, own, make, revoke, signIn } = site()
    const cookie = await signIn(await make('mac'))
    expect((await send('/board/me', { headers: own(cookie) })).status).toBe(200)
    await revoke('mac')
    expect((await send('/board/me', { headers: own(cookie) })).status).toBe(401)
    const page = await send('/', { headers: { cookie } })
    expect([page.status, page.headers.get('location')]).toEqual([303, '/login'])
  })

  it('sends a browser that came over plain http to https before it can type a token', async () => {
    const { send } = site()
    const page = await send('/login?a=b', {}, 'http://board.test')
    expect([page.status, page.headers.get('location')]).toEqual([308, 'https://board.test/login?a=b'])
    const typed = await send('/login', { method: 'POST', headers: { origin: 'http://board.test' }, body: new URLSearchParams({ token: ADMIN }) }, 'http://board.test')
    expect([typed.status, typed.headers.get('set-cookie')]).toEqual([403, null])
    // A board that is on http, in development, stays there, under a name a browser takes.
    const local = site('http://127.0.0.1:8790')
    expect((await local.login(ADMIN)).headers.get('set-cookie')).toMatch(/^board=(?!.*Secure)/)
  })
})

describe('a body too large for a Durable Object', () => {
  it("is refused before it's read whole: a reader's JSON, and a stranger's MCP request", async () => {
    const { team, make } = site()
    const reader = await make('screen', 'reader')
    const json = counted(32 * 1024 * 1024)
    const post = (url: string, token: string, body: ReadableStream) => new Request(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body, duplex: 'half' } as RequestInit)
    const refused = await team(post('https://board.test/api/board/messages', reader, json.body))
    expect([refused.status, ((await refused.json()) as any).error.code]).toEqual([413, 'too_large'])
    expect(json.read.bytes).toBeLessThan(9 * 1024 * 1024)

    const stranger = counted(3 * 1024 * 1024)
    const asked = await mcp({ url: 'https://board.test/api/board', fetch: team })(post('https://board.test/mcp', 'blt_nope', stranger.body))
    expect(asked.status).toBe(401)
    expect(stranger.read.bytes).toBeLessThan(256 * 1024)
  })
})
