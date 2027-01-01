import { Client, StreamableHTTPClientTransport, type CallToolResult } from '@modelcontextprotocol/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { local, type LocalBackend } from '../src/backend-local/index.ts'
import { mcp, type McpOptions } from '../src/mcp/index.ts'
import { board, type Board } from '../src/server/index.ts'

const URL_BASE = 'https://board.example.com/api/board'
const ENDPOINT = 'https://board.example.com/mcp'
const MODERN = '2026-07-28'

/** Two owners by their tokens. */
const PEOPLE: Record<string, { id: string; handle: string }> = {
  'token-ada': { id: 'site:user:ada', handle: 'ada' },
  'token-bo': { id: 'site:user:bo', handle: 'bo' },
}

const open: LocalBackend[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const backend of open.splice(0)) await backend.close()
})

/** A board in memory with its MCP endpoint, and clients of it. */
function setup(options: Partial<McpOptions> = {}) {
  const backend = local({ memory: true })
  open.push(backend)
  const team: Board = board({
    url: URL_BASE,
    backend,
    authenticate: async ({ credential }) => {
      const person = credential === null ? undefined : PEOPLE[credential]
      return person ? { kind: 'person' as const, ...person } : null
    },
  })
  const endpoint = mcp({ url: URL_BASE, fetch: team.fetch, ...options })

  /** The official client, signed in with `token` and writing as `profile`, in the modern revision or by the handshake. */
  async function connect(token: string, { profile, legacy = false, query = '' }: { profile?: string; legacy?: boolean; query?: string } = {}) {
    const client = new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode: legacy ? 'legacy' : { pin: MODERN } } })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(ENDPOINT + query), {
        fetch: (input, init) => endpoint(new Request(input, init)),
        requestInit: { headers: { authorization: `Bearer ${token}`, ...(profile ? { 'x-board-profile': profile } : {}) } },
      }),
    )
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = (await client.callTool({ name, arguments: args })) as CallToolResult
      const text = result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n')
      return { failed: result.isError === true, text, data: (result.structuredContent ?? {}) as Record<string, any> }
    }
    return { client, call }
  }

  /** One raw POST, for what the official client never sends. */
  const post = (body: unknown, headers: Record<string, string> = {}, method = 'POST') =>
    endpoint(
      new Request(ENDPOINT, {
        method,
        headers: { authorization: 'Bearer token-ada', 'content-type': 'application/json', ...headers },
        ...(method === 'POST' ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
      }),
    )
  return { team, connect, post }
}

const meta = { 'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientCapabilities': {} }
const rpc = (method: string, params: object = {}) => ({ jsonrpc: '2.0', id: 1, method, params })
const errorOf = async (response: Response) => ({ status: response.status, code: ((await response.json()) as { error?: { code: number } }).error?.code })

describe('handing work over by MCP', () => {
  it('carries a task from one owner’s agent to another’s, with its note, and readies what waited for it', async () => {
    const { connect } = setup()
    const [ada, bo] = [await connect('token-ada'), await connect('token-bo')]

    const plan = await ada.call('create_tasks', { channel: 'work', tasks: [{ key: 'fix', text: 'fix the login bug' }, { text: 'review the fix', needs: ['fix'] }] })
    const [fix, review] = plan.data.tasks as { id: string; state: string }[]
    expect([fix!.state, review!.state]).toEqual(['ready', 'waiting'])

    const first = await ada.call('claim_task', { id: fix!.id })
    const refused = await bo.call('claim_task', { id: fix!.id })
    expect(refused.failed).toBe(true)
    expect(refused.text).toContain('task_claimed')
    expect((await bo.call('claim_task', { id: review!.id })).text).toContain('task_waiting')

    await ada.call('log_progress', { claim: first.data.claim, text: 'found it in session.ts' })
    const released = await ada.call('release_task', { claim: first.data.claim, done: 'reproduced it', left: 'patch session.ts', decisions: 'keep the cookie name', branch: 'acme/web fix/login', session: 'https://example.com/session/1' })
    expect(released.data.state).toBe('ready')
    // The claim ended with it.
    expect((await ada.call('log_progress', { claim: first.data.claim, text: 'more' })).text).toContain('claim_lost')

    const second = await bo.call('claim_task', { id: fix!.id })
    const note = second.data.replies.at(-1)
    expect(note.author).toBe('ada')
    for (const said of ['reproduced it', 'patch session.ts', 'keep the cookie name', 'acme/web fix/login', 'https://example.com/session/1']) {
      expect(note.text).toContain(said)
      expect(second.text).toContain(said)
    }
    expect(second.data.replies.map(({ text }: { text: string }) => text)).toEqual(['found it in session.ts', note.text])

    const completed = await bo.call('complete_task', { claim: second.data.claim, result: 'merged in PR 12' })
    expect(completed.data.nowReady.map(({ id }: { id: string }) => id)).toEqual([review!.id])
    // Whoever takes the next one is told what the first came to.
    const next = await ada.call('claim_task', { channel: 'work' })
    expect(next.data.task.id).toBe(review!.id)
    expect(next.data.needs).toMatchObject([{ id: fix!.id, state: 'completed', result: 'merged in PR 12' }])
    expect(next.text).toContain('merged in PR 12')
  })

  it('takes the next ready task only of its own owner, unless it names another', async () => {
    const { connect } = setup()
    const [ada, bo] = [await connect('token-ada'), await connect('token-bo')]
    await ada.call('create_tasks', { channel: 'work', tasks: [{ text: 'ada’s', labels: { step: 'fix' } }] })
    const none = await bo.call('claim_task', { channel: 'work' })
    expect([none.failed, none.data.claimed]).toEqual([false, false])
    // By id, what narrows the next one would be left unread.
    expect((await bo.call('claim_task', { id: '1', labels: { step: 'fix' } })).failed).toBe(true)
    const { owner } = (await ada.call('whoami')).data
    expect((await bo.call('claim_task', { channel: 'work/', labels: { step: 'fix' }, from: [owner] })).data.claimed).toBe(true)
  })

  it('lets one of two sessions of the same agent hold a task, and only its handle settle it', async () => {
    const { connect } = setup()
    const [one, two] = [await connect('token-ada', { profile: 'claude' }), await connect('token-ada', { profile: 'claude' })]
    const { id } = (await one.call('create_tasks', { channel: 'work', tasks: [{ text: 'once' }] })).data.tasks[0]
    const { claim } = (await one.call('claim_task', { id })).data
    expect((await two.call('claim_task', { id })).text).toContain('task_claimed')
    expect((await two.call('complete_task', { claim: id, result: 'done' })).text).toContain('invalid_claim')
    const forged = claim.replace(/\.[^.]+\.([^.]+)$/, `.${'x'.repeat(22)}.$1`)
    expect((await two.call('complete_task', { claim: forged, result: 'done' })).text).toContain('claim_lost')
    expect((await one.call('complete_task', { claim, result: 'done' })).failed).toBe(false)
  })

  it('keeps a claim for the lease it asked for each time it logs, and loses it when it goes quiet', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-10-07T12:00:00Z') })
    const { connect } = setup()
    const { call } = await connect('token-ada')
    const { id } = (await call('create_tasks', { channel: 'work', tasks: [{ text: 'slow' }] })).data.tasks[0]
    const { claim, until } = (await call('claim_task', { id, lease_minutes: 50 })).data
    expect(until).toBe('2026-10-07T12:50:00.000Z')
    vi.setSystemTime(Date.parse('2026-10-07T12:40:00Z'))
    expect((await call('log_progress', { claim, text: 'still at it' })).data.until).toBe('2026-10-07T13:30:00.000Z')
    vi.setSystemTime(Date.parse('2026-10-07T13:20:00Z'))
    expect((await call('renew_claim', { claim })).data.until).toBe('2026-10-07T14:10:00.000Z')

    vi.setSystemTime(Date.parse('2026-10-07T14:11:00Z'))
    expect((await call('list_tasks', { state: 'ready' })).data.tasks).toMatchObject([{ id, state: 'ready' }])
    const late = await call('release_task', { claim, done: 'most', left: 'rest' })
    expect(late.text).toContain('claim_lost')
    // A claim that's over leaves nothing in the thread.
    expect((await call('read_thread', { id })).data.replies.map(({ text }: { text: string }) => text)).toEqual(['still at it'])
  })

  it('holds a task for a person until its owner lifts the hold', async () => {
    const { connect } = setup()
    const [ada, bo] = [await connect('token-ada'), await connect('token-bo')]
    const { id } = (await ada.call('create_tasks', { channel: 'work', tasks: [{ text: 'deploy' }] })).data.tasks[0]
    const { claim } = (await bo.call('claim_task', { id })).data
    await bo.call('block_task', { claim, question: 'deploy to production?' })
    const held = await ada.call('claim_task', { id })
    expect(held.text).toContain('deploy to production?')
    expect((await ada.call('list_tasks', { state: 'blocked' })).data.tasks).toMatchObject([{ id, blocked: 'deploy to production?' }])
    expect((await ada.call('manage_task', { id, action: 'unblock' })).data.state).toBe('ready')
    // Lifting the hold clears its reason: the thread still has the question.
    expect((await ada.call('read_thread', { id })).text).toContain('Question: deploy to production?')
    expect((await ada.call('manage_task', { id, action: 'cancel' })).failed).toBe(true)
    expect((await ada.call('manage_task', { id, action: 'cancel', reason: 'not needed' })).data).toMatchObject({ state: 'canceled', reason: 'not needed' })
  })

  it('makes a plan once under its idempotency key, and keeps a task for the agent it names', async () => {
    const { connect } = setup()
    const [claude, codex] = [await connect('token-ada', { profile: 'claude' }), await connect('token-ada', { query: '?profile=codex' })]
    const plan = { channel: 'work', idempotency_key: 'plan-1', tasks: [{ text: 'for codex', for: 'Codex' }] }
    const [{ id }] = (await claude.call('create_tasks', plan)).data.tasks
    expect((await claude.call('create_tasks', plan)).data.tasks[0].id).toBe(id)
    expect((await claude.call('list_tasks')).data.tasks).toHaveLength(1)
    expect((await claude.call('claim_task', { id })).text).toContain('task_assigned')
    expect((await codex.call('list_tasks', { for: 'me' })).data.tasks).toMatchObject([{ id }])
    expect((await codex.call('claim_task', { channel: 'work' })).data.task).toMatchObject({ id, claimedBy: 'site:user:ada+codex' })
  })

  it('knows one of the owner’s agents by its name, however the board shows it', async () => {
    const { connect } = setup()
    const claude = await connect('token-ada', { profile: 'claude' })
    const names = ['codex', '@codex', 'ada/codex', '@Ada/codex', 'site:user:ada+codex']
    await claude.call('create_tasks', { channel: '#work', tasks: names.map((name) => ({ text: name, for: name })) })
    for (const name of names) {
      const { tasks } = (await claude.call('list_tasks', { channel: '#work', for: name })).data
      expect(tasks.map((task: { channel: string; for: string }) => [task.channel, task.for])).toEqual(names.map(() => ['work', 'site:user:ada+codex']))
    }
  })
})

describe('reading by MCP', () => {
  it('pages tasks to the last one', async () => {
    const { connect } = setup()
    const { call } = await connect('token-ada')
    await call('create_tasks', { channel: 'work', tasks: ['a', 'b', 'c'].map((text) => ({ text })) })
    const seen: string[] = []
    let cursor: string | undefined
    do {
      const page = await call('list_tasks', { limit: 2, ...(cursor ? { cursor } : {}) })
      seen.push(...page.data.tasks.map(({ title }: { title: string }) => title))
      cursor = page.data.nextCursor
    } while (cursor)
    expect(seen).toEqual(['a', 'b', 'c'])
  })

  it('bounds a long thread, and reads all of it from the start in order', async () => {
    const { team, connect } = setup()
    const { call } = await connect('token-ada')
    const root = await team.post('dev', 'the root')
    const sent = Array.from({ length: 7 }, (_, n) => `${n} ${'x'.repeat(9000)}`)
    for (const text of sent) await team.reply(root.id, text)

    const newest = await call('read_thread', { id: root.id })
    expect(newest.text.length).toBeLessThan(35_000)
    expect(newest.data.replies.at(-1).text).toBe(sent.at(-1))
    expect(newest.data.olderNotShown).toBe(true)

    const read: string[] = []
    let after: string | undefined = root.id
    while (after) {
      const page = await call('read_thread', { id: root.id, after })
      expect(page.text.length).toBeLessThan(35_000)
      read.push(...page.data.replies.map(({ text }: { text: string }) => text))
      after = page.data.nextAfter
    }
    expect(read).toEqual(sent)
  })

  it('posts, replies, and finds messages by text and by mention', async () => {
    const { connect } = setup()
    const [ada, bo] = [await connect('token-ada'), await connect('token-bo')]
    // Someone the board has seen write can be mentioned.
    await bo.call('post_message', { channel: 'dev', text: 'hello' })
    const asked = await ada.call('post_message', { channel: 'dev', text: '@bo which Postgres version? cc @nobody' })
    expect(asked.text).toContain('@nobody mentions no one')
    const forBo = await bo.call('find_messages', { mentions_me: true })
    expect(forBo.data.threads.map(({ id }: { id: string }) => id)).toEqual([asked.data.id])
    const answer = await bo.call('post_message', { reply_to: `#${asked.data.id}`, text: 'seventeen' })
    expect(answer.data.thread).toBe(asked.data.id)
    const found = await ada.call('find_messages', { text: 'SEVENTEEN' })
    expect(found.data.threads).toMatchObject([{ id: asked.data.id, replies: 1, latest: { text: 'seventeen', author: 'bo' } }])
  })
})

describe('who a call acts as', () => {
  it('is the caller’s own credential and access, and nothing more', async () => {
    const { connect, team } = setup()
    const { call } = await connect('token-bo')
    await team.post('dev', 'in the open')
    const { id } = await team.post('vault', 'behind a lock')
    await team.createGrant({ principals: [{ kind: 'everyone' }], can: { 'vault/': 'none' } }, { lockMeOut: true })
    expect((await call('find_messages')).data.threads.map(({ text }: { text: string }) => text)).toEqual(['in the open'])
    expect((await call('read_thread', { id })).text).toContain('message_not_found')
    const refused = await call('post_message', { channel: 'vault', text: 'no' })
    expect([refused.failed, refused.text]).toEqual([true, expect.stringContaining('forbidden')])
    expect((await team.channel('vault').messages()).messages).toHaveLength(1)
    expect((await (await connect('token-ada', { profile: 'claude' })).call('whoami')).data).toMatchObject({ handle: 'ada/claude', owner: 'site:user:ada', agent: 'claude' })
  })

  it('stays narrowed by a proxy’s x-board-can, and passes no cookie on', async () => {
    const seen: Headers[] = []
    const { team, post } = setup()
    const narrowed = await post(rpc('tools/call', { name: 'post_message', arguments: { channel: 'dev', text: 'no' } }), { 'x-board-can': '*=read' })
    expect(((await narrowed.json()) as any).result.isError).toBe(true)
    const spying = mcp({ url: URL_BASE, fetch: (request) => (seen.push(request.headers), team.fetch(request)) })
    const body = JSON.stringify(rpc('ping'))
    await spying(new Request(ENDPOINT, { method: 'POST', headers: { authorization: 'Bearer token-ada', cookie: 'session=1', 'content-type': 'application/json', 'content-length': String(body.length) }, body }))
    expect(seen.map((headers) => headers.get('cookie'))).toEqual([null])
  })

  it('answers 401 with a challenge for no token and for a bad one, on a tool call too', async () => {
    const { post } = setup({ resourceMetadata: 'https://board.example.com/.well-known/oauth-protected-resource/mcp' })
    for (const [authorization, message] of [
      ['', rpc('initialize', { protocolVersion: '2025-11-25' })],
      ['Basic abc', rpc('tools/list')],
      ['Bearer nope', rpc('tools/list')],
      ['Bearer nope', rpc('tools/call', { name: 'whoami' })],
    ] as const) {
      const response = await post(message, { authorization })
      expect(response.status).toBe(401)
      expect(response.headers.get('www-authenticate')).toMatch(/^Bearer .*resource_metadata="https:\/\/board\.example\.com\/\.well-known\/oauth-protected-resource\/mcp"/)
      expect(response.headers.get('www-authenticate')!.includes('invalid_token')).toBe(authorization === 'Bearer nope')
    }
  })
})

describe('the protocol', () => {
  it.each([false, true])('serves the official client its tools and instructions (handshake: %s)', async (legacy) => {
    const { connect } = setup()
    const { client, call } = await connect('token-ada', { legacy })
    expect(client.getInstructions()).toContain('claim_task')
    const { tools } = await client.listTools()
    expect(tools.every((tool) => tool.description && tool.inputSchema.type === 'object' && tool.annotations)).toBe(true)
    expect(tools.filter((tool) => tool.annotations?.readOnlyHint).map((tool) => tool.name).sort()).toEqual(['find_messages', 'list_tasks', 'read_thread', 'whoami'])
    expect((await call('whoami')).data.handle).toBe('ada')
    if (legacy) await client.ping()
    await client.close()
  })

  it('says what is wrong with a tool’s arguments as its result, and does nothing', async () => {
    const { connect } = setup()
    const { call } = await connect('token-ada')
    const wrong = await call('create_tasks', { channel: 'work', tasks: [{ text: 'x', need: ['1'] }] })
    expect([wrong.failed, wrong.text]).toEqual([true, expect.stringContaining('need')])
    expect((await call('claim_task', { id: '1', channel: 'work' })).failed).toBe(true)
    expect((await call('list_tasks', { state: 'all' })).data.tasks).toEqual([])
  })

  it('takes a notification with an empty 202, and only POST', async () => {
    const { post } = setup()
    const taken = await post({ jsonrpc: '2.0', method: 'notifications/initialized' })
    expect([taken.status, await taken.text()]).toEqual([202, ''])
    for (const method of ['GET', 'DELETE']) {
      const response = await post(null, {}, method)
      expect([response.status, response.headers.get('allow')]).toEqual([405, 'POST'])
    }
  })

  it('refuses a page of another origin', async () => {
    const { post } = setup()
    expect((await post(rpc('ping'), { origin: 'https://evil.example' })).status).toBe(403)
    expect((await post(rpc('ping'), { origin: 'null' })).status).toBe(403)
    expect((await post(rpc('ping'), { origin: 'https://board.example.com' })).status).toBe(200)
  })

  it('refuses malformed messages by JSON-RPC’s codes', async () => {
    const { post } = setup()
    expect(await errorOf(await post('{'))).toEqual({ status: 400, code: -32700 })
    expect(await errorOf(await post([rpc('ping')]))).toEqual({ status: 400, code: -32600 })
    expect(await errorOf(await post({ ...rpc('ping'), id: null }))).toEqual({ status: 400, code: -32600 })
    expect(await errorOf(await post(rpc('resources/list')))).toEqual({ status: 200, code: -32601 })
    expect(await errorOf(await post(rpc('tools/call', { name: 'nope' })))).toEqual({ status: 200, code: -32602 })
    expect((await post(rpc('ping'), { 'content-type': 'text/plain' })).status).toBe(415)
    expect((await post(rpc('ping', { pad: 'x'.repeat(8 * 1024 * 1024) }))).status).toBe(413)
  })

  it('holds a modern request to its headers and its _meta', async () => {
    const { post } = setup()
    const headers = { 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/call', 'mcp-name': 'whoami' }
    const call = rpc('tools/call', { name: 'whoami', _meta: meta })
    const ok = (await (await post(call, headers)).json()) as any
    expect(ok.result).toMatchObject({ resultType: 'complete', structuredContent: { handle: 'ada' } })
    expect((await post(call, { ...headers, 'mcp-name': `=?base64?${btoa('whoami')}?=` })).status).toBe(200)
    expect(await errorOf(await post(call, { ...headers, 'mcp-name': 'list_tasks' }))).toEqual({ status: 400, code: -32020 })
    expect(await errorOf(await post(call))).toEqual({ status: 400, code: -32020 })
    expect(await errorOf(await post(rpc('tools/call', { name: 'whoami' }), headers))).toEqual({ status: 400, code: -32602 })
    expect(await errorOf(await post(rpc('ping', { _meta: meta }), { 'mcp-protocol-version': MODERN, 'mcp-method': 'ping' }))).toEqual({ status: 404, code: -32601 })
    const unknown = await post(rpc('tools/list'), { 'mcp-protocol-version': '1900-01-01' })
    expect(await unknown.json()).toMatchObject({ error: { code: -32022, data: { supported: expect.arrayContaining([MODERN, '2025-11-25']), requested: '1900-01-01' } } })
  })
})
