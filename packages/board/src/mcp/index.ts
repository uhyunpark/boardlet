// `boardlet/mcp`: a board as a remote MCP server, over stateless Streamable HTTP. It holds no
// permissions, sessions, or state of its own: each request acts through the board's own HTTP handler
// with the credential the caller sent, so what a caller may do is the board's to say.
import { z } from 'zod'
import { BoardError, createBoardClient, type BoardClient } from '../client/client.ts'
import { readCapped } from '../server/routing.ts'
import { VERSION } from '../version.ts'
import { INSTRUCTIONS, TOOLS, type ToolResult } from './tools.ts'

export type McpOptions = {
  /** The board's API base, `https://board.example.com/api/board`: the same `url` board() has. */
  url: string
  /** The board's own handler, `board({ … }).fetch`, or whatever reaches it. */
  fetch: (request: Request) => Promise<Response>
  /**
   * The seam for OAuth: the URL of an RFC 9728 protected resource metadata document, which every 401
   * then names, so a client that signs in by itself finds the authorization server there. MCP serves
   * neither document. The access tokens that server issues are the board's `authenticate` to recognize,
   * as any other bearer token.
   */
  resourceMetadata?: string
}

/** The revision with no handshake: each request says its version and what its client can do in `_meta`. */
const MODERN = '2026-07-28'
/** The revisions that open with `initialize`, newest first. 2025-03-26 is left out: it takes JSON-RPC batches. */
const LEGACY = ['2025-11-25', '2025-06-18']
const SUPPORTED = [MODERN, ...LEGACY]

const META = 'io.modelcontextprotocol/'
const SERVER = { name: 'boardlet', title: 'Board', version: VERSION }
const CAPABILITIES = { tools: {} }
/** How long a client may keep the tool list: short, since a deploy can change it and nothing announces that. */
const CACHE = { ttlMs: 300_000, cacheScope: 'private' }

/** As much as a request may be, as the API's JSON: a hundred tasks at a message's 10,000 characters, most of them escaped. */
const BODY_MAX = 8 * 1024 * 1024

/** What a caller may send before the board knows its token. */
const UNKNOWN_BODY_MAX = 64 * 1024

const PARSE_ERROR = -32700
const INVALID_REQUEST = -32600
const METHOD_NOT_FOUND = -32601
const INVALID_PARAMS = -32602
const INTERNAL = -32603
const HEADER_MISMATCH = -32020
const UNSUPPORTED_VERSION = -32022

type Id = string | number | null

/** A request MCP refuses: the HTTP status, and the JSON-RPC error in its body. */
class Refusal extends Error {
  readonly status: number
  readonly code: number
  readonly data: unknown
  constructor(status: number, code: number, message: string, data?: unknown) {
    super(message)
    this.status = status
    this.code = code
    this.data = data
  }
}

const record = (value: unknown): Record<string, unknown> | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null)

/** `Mcp-Name` as its client meant it: a name that isn't plain ASCII comes as `=?base64?…?=`. */
function headerValue(value: string | null): string | null {
  const encoded = value === null ? undefined : /^=\?base64\?(.*)\?=$/.exec(value)?.[1]
  if (encoded === undefined) return value
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0)))
  } catch {
    return null
  }
}

/** The tools as `tools/list` answers them, always in one order. */
const listed = TOOLS.map(({ name, title, description, input, annotations }) => {
  const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(input, { io: 'input' })
  return { name, title, description, inputSchema, annotations }
})

/**
 * The board as an MCP endpoint: `(request) => Response`, for the one path clients are given (`/mcp`).
 * It takes POST only, answers each request with one JSON body, and keeps nothing between them. A
 * caller sends the board's bearer token, and may name the agent it writes as with `x-board-profile`,
 * or where a client can't send headers of its own, with `/mcp?profile=claude`.
 */
export function mcp(options: McpOptions): (request: Request) => Promise<Response> {
  const origin = new URL(options.url).origin

  function answer(status: number, body: unknown, headers: Record<string, string> = {}): Response {
    return Response.json(body, { status, headers })
  }

  const failed = (id: Id, { status, code, message, data }: Refusal, headers?: Record<string, string>) =>
    answer(status, { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } }, headers)

  /** A 401, with where to sign in when there's somewhere. A code outside JSON-RPC's own range is the HTTP status. */
  function unauthorized(id: Id, message: string, sent: boolean): Response {
    const params = ['realm="board"', ...(sent ? ['error="invalid_token"'] : []), ...(options.resourceMetadata ? [`resource_metadata="${options.resourceMetadata}"`] : [])]
    return failed(id, new Refusal(401, 401, message), { 'www-authenticate': `Bearer ${params.join(', ')}` })
  }

  /**
   * The handle this request acts through: its own bearer token, and what it says of itself. A proxy
   * that narrows an agent with `x-board-can` narrows it here too. No other header goes on: a cookie
   * would let a page act as whoever is signed in.
   */
  function handle(request: Request, authorization: string): BoardClient {
    const headers: Record<string, string> = { authorization }
    for (const name of ['x-board-profile', 'x-board-can']) {
      const value = request.headers.get(name)
      if (value !== null) headers[name] = value
    }
    const profile = new URL(request.url).searchParams.get('profile')
    if (profile && headers['x-board-profile'] === undefined) headers['x-board-profile'] = profile
    return createBoardClient({ url: options.url, headers, fetch: (input, init) => options.fetch(new Request(input, init)) })
  }

  /** The request's JSON-RPC message. A batch is refused: no revision served here has them. */
  async function messageOf(request: Request): Promise<Record<string, unknown>> {
    if (!/^application\/json\b/i.test(request.headers.get('content-type') ?? '')) throw new Refusal(415, 415, 'send the message as content-type: application/json')
    let text: string
    try {
      text = new TextDecoder().decode(await readCapped(request, BODY_MAX))
    } catch {
      throw new Refusal(413, 413, `a request is at most ${BODY_MAX / 1024 / 1024} MB`)
    }
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      throw new Refusal(400, PARSE_ERROR, 'the body is not valid JSON')
    }
    const message = record(body)
    if (message?.jsonrpc !== '2.0') throw new Refusal(400, INVALID_REQUEST, 'the body is one JSON-RPC 2.0 message')
    return message
  }

  /** Whether a request is the modern revision's, checked as that one says: its headers and its body name the same call. */
  function modern(request: Request, method: string, params: Record<string, unknown>): boolean {
    const header = request.headers.get('mcp-protocol-version')
    const meta = record(params._meta)
    const named = meta?.[`${META}protocolVersion`]
    const requested = named ?? header
    if (requested !== null && requested !== undefined && !SUPPORTED.includes(requested as string))
      throw new Refusal(400, UNSUPPORTED_VERSION, 'Unsupported protocol version', { supported: SUPPORTED, requested })
    if (requested !== MODERN && header !== MODERN) return false
    if (named === undefined) throw new Refusal(400, INVALID_PARAMS, `_meta needs ${META}protocolVersion`)
    if (record(meta?.[`${META}clientCapabilities`]) === null) throw new Refusal(400, INVALID_PARAMS, `_meta needs ${META}clientCapabilities`)
    const pairs: [string, string | null, unknown][] = [
      ['MCP-Protocol-Version', header, named],
      ['Mcp-Method', request.headers.get('mcp-method'), method],
      ...(method === 'tools/call' ? [['Mcp-Name', headerValue(request.headers.get('mcp-name')), params.name] as [string, string | null, unknown]] : []),
    ]
    for (const [name, sent, inBody] of pairs)
      if (sent !== inBody) throw new Refusal(400, HEADER_MISMATCH, `Header mismatch: ${name} is ${sent === null ? 'missing' : `'${sent}'`}, and the body says '${String(inBody)}'`)
    return true
  }

  async function call(team: BoardClient, params: Record<string, unknown>): Promise<ToolResult> {
    const tool = TOOLS.find(({ name }) => name === params.name)
    if (!tool) throw new Refusal(200, INVALID_PARAMS, `Unknown tool: ${String(params.name)}`)
    return tool.call(team, params.arguments ?? {})
  }

  async function result(team: BoardClient, method: string, params: Record<string, unknown>, isModern: boolean): Promise<object> {
    if (method === 'tools/call') return call(team, params)
    const known = method === 'tools/list' || (isModern ? method === 'server/discover' : method === 'initialize' || method === 'ping')
    // The modern revision answers a method it hasn't with a 404; the ones before it, in a 200.
    if (!known) throw new Refusal(isModern ? 404 : 200, METHOD_NOT_FOUND, `Method not found: ${method}`)
    // Nothing else here asks the board anything, and a client should hear at once that its token is no good.
    await team.me()
    switch (method) {
      case 'initialize': {
        if (typeof params.protocolVersion !== 'string') throw new Refusal(200, INVALID_PARAMS, 'initialize needs protocolVersion')
        // One it doesn't speak gets the newest it opens a handshake with, and the client decides.
        const protocolVersion = LEGACY.includes(params.protocolVersion) ? params.protocolVersion : LEGACY[0]
        return { protocolVersion, capabilities: CAPABILITIES, serverInfo: SERVER, instructions: INSTRUCTIONS }
      }
      case 'server/discover':
        return { supportedVersions: SUPPORTED, capabilities: CAPABILITIES, instructions: INSTRUCTIONS, ...CACHE }
      case 'tools/list':
        if (params.cursor !== undefined) throw new Refusal(200, INVALID_PARAMS, 'the tools are one page: there is no cursor')
        return { tools: listed, ...(isModern ? CACHE : {}) }
      default:
        return {}
    }
  }

  return async (request) => {
    let id: Id = null
    const authorization = request.headers.get('authorization')
    try {
      // A page elsewhere has no business here, whatever name it reached this host by (DNS rebinding).
      const from = request.headers.get('origin')
      if (from !== null && from !== origin) throw new Refusal(403, 403, `requests from ${from} aren't taken`)
      // There's no stream to GET and no session to DELETE.
      if (request.method !== 'POST') return failed(null, new Refusal(405, 405, 'this endpoint takes POST'), { allow: 'POST' })
      if (!authorization || !/^bearer +\S/i.test(authorization)) return unauthorized(null, 'send the board a token: Authorization: Bearer <token>', false)

      // A long body is held in memory whole, so only for someone the board knows.
      const length = request.headers.get('content-length')
      if (length === null || Number(length) > UNKNOWN_BODY_MAX) await handle(request, authorization).me()
      const message = await messageOf(request)
      const { method } = message
      if (typeof method === 'string' && message.id === undefined) return new Response(null, { status: 202 })
      // A response, from a client that thinks it was asked something: taken, as the handshake revisions say, and dropped.
      if (method === undefined && ('result' in message || 'error' in message)) return new Response(null, { status: 202 })
      if (typeof method !== 'string' || (typeof message.id !== 'string' && typeof message.id !== 'number')) throw new Refusal(400, INVALID_REQUEST, 'a request has a method, and an id that is a string or a number')
      id = message.id
      const params = record(message.params ?? {})
      if (!params) throw new Refusal(400, INVALID_PARAMS, 'params is an object')

      const isModern = modern(request, method, params)
      const answered = await result(handle(request, authorization), method, params, isModern)
      return answer(200, { jsonrpc: '2.0', id, result: isModern ? { resultType: 'complete', ...answered, _meta: { [`${META}serverInfo`]: SERVER } } : answered })
    } catch (error) {
      if (error instanceof Refusal) return failed(id, error)
      if (error instanceof BoardError) {
        if (error.status === 401) return unauthorized(id, `the board didn't take this token: ${error.message}`, true)
        // What the board refuses before any tool runs is how the request names itself: its profile, say.
        if (error.status >= 400 && error.status < 500) return failed(id, new Refusal(400, INVALID_PARAMS, error.message))
        return failed(id, new Refusal(503, INTERNAL, `the board didn't answer: ${error.message}`))
      }
      console.error('[board] mcp:', error)
      return failed(id, new Refusal(500, INTERNAL, 'internal error'))
    }
  }
}
