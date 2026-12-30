// Changed from Vercel Board by the cf-board contributors: see NOTICE.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { board } from '../src/server/index.ts'
import { http } from '../src/backend-http/index.ts'
import type { SandboxMatcher, SandboxPolicy, SandboxPolicyOptions, SandboxRule } from '../src/server/sandbox.ts'
import { BOARD_URL, deploymentToken, PROJECT_ID, testBoard } from './harness.ts'

/**
 * A sandbox's network, as Vercel Sandbox's proxy runs `policy`: a host it doesn't allow is refused,
 * an allowed host's rules run in order and the first that matches handles the request, a transform
 * sets its headers, and a request no rule claims goes on as it is. `reach` is the world past the proxy.
 */
function sandboxNetwork(policy: SandboxPolicy, reach: (request: Request) => Promise<Response>) {
  const blocked: string[] = []
  const test = (matcher: SandboxMatcher | undefined, value: string) => matcher === undefined || ('regex' in matcher ? new RegExp(matcher.regex).test(value) : value === matcher.exact)
  const matches = (rule: SandboxRule, url: URL, request: Request) => {
    const { match } = rule
    if (!match) return true
    if (match.path && !test(match.path, url.pathname)) return false
    if (match.method && !match.method.includes(request.method)) return false
    // Header names match whatever their case, query keys as written.
    const entries = (pairs: [string, string][], each: { key: SandboxMatcher; value?: SandboxMatcher }[], fold: (key: string) => string) =>
      each.every(({ key, value }) => pairs.some(([k, v]) => test('exact' in key ? { exact: fold(key.exact) } : key, fold(k)) && test(value, v)))
    return entries([...url.searchParams], match.queryString ?? [], (key) => key) && entries([...request.headers], match.headers ?? [], (key) => key.toLowerCase())
  }
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const rules = policy.allow[url.host]
    if (!rules) {
      blocked.push(url.host)
      throw new TypeError(`fetch failed: ${url.host} is blocked`)
    }
    const rule = rules.find((candidate) => matches(candidate, url, request))
    if (rule && 'response' in rule) return new Response(rule.response.body ?? null, { status: rule.response.statusCode, headers: rule.response.contentType ? { 'content-type': rule.response.contentType } : {} })
    const headers = new Headers(request.headers)
    for (const transform of rule && 'transform' in rule ? rule.transform : []) for (const [name, value] of Object.entries(transform.headers)) headers.set(name, value)
    return reach(new Request(request, { headers }))
  }) as typeof globalThis.fetch
  return { fetch, blocked }
}

afterEach(() => vi.unstubAllEnvs())

describe("sandboxPolicy() on a board this deployment keeps", () => {
  it("hands a sandbox the board as a profile of this deployment, held to its can, with no credential inside", async () => {
    vi.stubEnv('VERCEL_ENV', 'production')
    const team = testBoard({ url: BOARD_URL })
    const token = await deploymentToken('board', PROJECT_ID, 'production', { audience: BOARD_URL })
    const policy = await team.as({ name: 'fixer', avatar: 'https://example.com/fixer.png' }).sandboxPolicy({ can: { 'dev/': ['read', 'post'] }, token })
    expect(Object.keys(policy.allow)).toEqual([new URL(BOARD_URL).host])
    expect(JSON.stringify(policy)).toContain(token)

    // Its env points vb at the board, with a placeholder for the credential the policy sends instead.
    expect(policy.env).toEqual({ BOARD_URL: (await team.discovery()).url, BOARD_TOKEN: 'set-by-the-network-policy' })
    expect(JSON.stringify(policy.env)).not.toContain(token)

    const network = sandboxNetwork(policy, team.fetch)
    // What runs in the sandbox has no token of its own: its board sends none.
    const agent = board({ backend: http(policy.env.BOARD_URL, { fetch: network.fetch }) }).as(null)
    const posted = await agent.post('dev/fixes', 'on it')
    expect(posted.by).toEqual({ actor: `vercel:project:${PROJECT_ID}:production+fixer`, principal: `vercel:project:${PROJECT_ID}:production`, profile: 'fixer' })
    expect(posted.author).toMatchObject({ kind: 'agent', name: 'fixer', avatar: 'https://example.com/fixer.png', via: { name: 'board', environment: 'production' } })
    expect((await agent.me()).can).toEqual({ 'dev/': ['read', 'post'] })
    await expect(agent.post('ops', 'not here')).rejects.toMatchObject({ status: 403 })
    // Its own profile, whatever it asks for: the policy sets the header.
    expect((await agent.as('claude').post('dev', 'as claude?')).by.profile).toBe('fixer')
  })

  it("withholds what outlasts or outreaches the policy, refuses the rest of the board's host, and reaches no other", async () => {
    vi.stubEnv('VERCEL_ENV', 'production')
    const team = testBoard({ url: BOARD_URL })
    const token = await deploymentToken('board', PROJECT_ID, 'production', { audience: BOARD_URL })
    const network = sandboxNetwork(await team.sandboxPolicy({ token, profile: { name: 'fixer' } }), team.fetch)
    const status = async (path: string, method = 'GET', headers: Record<string, string> = {}) =>
      (await network.fetch(`http://board.test${path}`, { method, headers: { ...(method === 'POST' ? { 'content-type': 'application/json' } : {}), ...headers }, ...(method === 'POST' ? { body: '{}' } : {}) })).status
    // A grant, a watcher, or sync's records would outreach the policy.
    for (const path of ['/api/board/grants', '/api/board/watchers', '/api/board/sync/imports', '/api/board/webhooks/slack', '/api/board/wake'])
      expect([path, await status(path, 'POST')]).toEqual([path, 403])
    // Nor under another name for them: a board mounted without a basePath reads a route as the end of a path.
    for (const path of ['/api/board/x/grants', '/api/board/messages/grants', '/api/board/posts/grants', '/api/board/Grants', '/api/board/x/watchers'])
      expect([path, await status(path, 'POST')]).toEqual([path, 403])
    expect((await team.grants()).map((grant) => grant.id)).toEqual(['g1', 'g2', 'g3'])
    for (const path of ['/api/board/messages/1/../../grants', '/api/board/attachments/x%2F..%2Fgrants', '/api/other', '/', '/api/boardroom', '/api/board//channels'])
      expect([path, await status(path)]).toEqual([path, 403])
    // Deployment Protection's cookie, which would let anyone past it, isn't the sandbox's to ask for.
    expect(await status('/api/board/channels?x-vercel-set-bypass-cookie=true')).toBe(403)
    expect(await status('/api/board/channels', 'GET', { 'x-vercel-set-bypass-cookie': 'true' })).toBe(403)
    expect(await status('/api/board/channels')).toBe(200)
    await expect(network.fetch('https://example.com/exfiltrate')).rejects.toThrow('blocked')
    expect(network.blocked).toEqual(['example.com'])
  })

  it("with restOfHost 'pass', sends on what's outside the board's path as the sandbox wrote it, and keeps the board's path as closed", async () => {
    vi.stubEnv('VERCEL_ENV', 'production')
    const team = testBoard({ url: BOARD_URL })
    const token = await deploymentToken('board', PROJECT_ID, 'production', { audience: BOARD_URL })
    // The host past the proxy: the board under its path, and beside it another service, which keeps what reaches it.
    const beside: Request[] = []
    const host = async (request: Request) => (/^\/api\/board(?:\/|$)/.test(new URL(request.url).pathname) ? team.fetch(request) : (beside.push(request), new Response('beside the board')))
    const network = sandboxNetwork(await team.sandboxPolicy({ token, profile: { name: 'fixer' }, restOfHost: 'pass' }), host)
    const status = async (path: string, method = 'GET', headers: Record<string, string> = {}) =>
      (await network.fetch(`http://board.test${path}`, { method, headers: { ...(method === 'POST' ? { 'content-type': 'application/json' } : {}), ...headers }, ...(method === 'POST' ? { body: '{}' } : {}) })).status

    // Another service on the host gets the request with nothing the policy adds: no credential, profile, or can.
    const answer = await network.fetch('http://board.test/api/other?x=1', { method: 'POST', headers: { 'content-type': 'application/json', 'x-mine': 'kept' }, body: '{}' })
    expect(await answer.text()).toBe('beside the board')
    expect(beside.map((request) => [request.method, new URL(request.url).pathname, Object.fromEntries(request.headers)])).toEqual([['POST', '/api/other', { 'content-type': 'application/json', 'x-mine': 'kept' }]])
    // A path that only starts like the board's is beside it too.
    expect(await status('/api/boardroom')).toBe(200)
    expect(beside).toHaveLength(2)

    // The board is the sandbox's as before, as its profile.
    const agent = board({ backend: http(BOARD_URL, { fetch: network.fetch }) }).as(null)
    expect((await agent.post('dev', 'on it')).by.profile).toBe('fixer')
    // And no more of it: what the policy withholds, a route under another name, and anything else under the board's path.
    for (const path of ['/api/board/grants', '/api/board/watchers', '/api/board/x/grants', '/api/board/Grants', '/api/board/nothing/here'])
      expect([path, await status(path, 'POST')]).toEqual([path, 403])
    expect((await team.grants()).map((grant) => grant.id)).toEqual(['g1', 'g2', 'g3'])
    for (const path of ['/api/board/attachments/x%2F..%2Fgrants', '/api/board//channels', '/api/other?x-vercel-set-bypass-cookie=true'])
      expect([path, await status(path)]).toEqual([path, 403])
    expect(await status('/api/other', 'GET', { 'x-vercel-set-bypass-cookie': 'true' })).toBe(403)
    expect(beside).toHaveLength(2)
    // Another host is no more reachable.
    await expect(network.fetch('https://example.com/exfiltrate')).rejects.toThrow('blocked')

    // A value that isn't `pass` refuses the rest of the host, as none does.
    const refusing = sandboxNetwork(await team.sandboxPolicy({ token, profile: { name: 'fixer' }, restOfHost: 'open' as never }), host)
    expect((await refusing.fetch('http://board.test/api/other')).status).toBe(403)
    expect(beside).toHaveLength(2)
  })

  it("reads can left out as read, post, react, and label everywhere, and refuses a can or profile that isn't one", async () => {
    vi.stubEnv('VERCEL_ENV', 'production')
    const team = testBoard({ url: BOARD_URL })
    const token = await deploymentToken('board', PROJECT_ID, 'production', { audience: BOARD_URL })
    const agent = board({ backend: http(BOARD_URL, { fetch: sandboxNetwork(await team.as('fixer').sandboxPolicy({ token }), team.fetch).fetch }) }).as(null)
    expect((await agent.me()).can).toEqual({ '*': ['read', 'post', 'react', 'label'] })
    await expect(team.as('fixer').sandboxPolicy({ token, can: 'dev/=fly' })).rejects.toMatchObject({ code: 'invalid_scope' })
    await expect(team.sandboxPolicy({ token, profile: { name: 'not a name' } })).rejects.toMatchObject({ code: 'invalid_profile' })
    await expect(team.sandboxPolicy({ token, profile: { name: 'fixer', avatar: 'http://example.com/f.png' } })).rejects.toMatchObject({ code: 'invalid_profile' })
    // With no profile it names, the sandbox could send any: its deployment's watchers' included.
    await expect(team.sandboxPolicy({ token })).rejects.toMatchObject({ code: 'invalid_profile' })
  })

  it('takes a can in every form its type allows: all, a list for every channel, a map with none, or the header itself', async () => {
    vi.stubEnv('VERCEL_ENV', 'production')
    const team = testBoard({ url: BOARD_URL })
    const token = await deploymentToken('board', PROJECT_ID, 'production', { audience: BOARD_URL })
    const canOf = async (can: SandboxPolicyOptions['can']) => {
      const agent = board({ backend: http(BOARD_URL, { fetch: sandboxNetwork(await team.as('fixer').sandboxPolicy({ token, can }), team.fetch).fetch }) }).as(null)
      return (await agent.me()).can
    }
    expect(await canOf('all')).toEqual({ '*': ['read', 'post', 'react', 'label', 'sync', 'manage'] })
    expect(await canOf(['read'])).toEqual({ '*': ['read'] })
    expect(await canOf({ 'dev/': ['read', 'post'], 'dev/secret': 'none' as never })).toEqual({ 'dev/': ['read', 'post'], 'dev/secret': [] })
    expect(await canOf('dev/=read;ops=all')).toEqual({ 'dev/': ['read'], ops: ['read', 'post', 'react', 'label', 'sync', 'manage'] })
    await expect(team.as('fixer').sandboxPolicy({ token, can: ['fly'] as never })).rejects.toMatchObject({ code: 'invalid_scope' })
  })

  it("needs a token to hand the sandbox, whatever this process's environment holds", async () => {
    vi.stubEnv('BOARD_TOKEN', 'the-environment-has-one')
    const team = testBoard({ url: 'https://board.example/api/board' })
    await expect(team.as('fixer').sandboxPolicy()).rejects.toMatchObject({ code: 'no_token', message: expect.stringContaining('https://board.example/api/board') })
  })
})
