// `boardlet/worker`: the whole board as a Worker. `export { default, BoardObject } from 'boardlet/worker'`
// is an app; the parts are `boardlet/backend-cloudflare` and `boardlet/mcp`, to put together your own.
import { DurableObject } from 'cloudflare:workers'
import { cloudflare, r2, tokens, type CloudflareBackend, type R2Files, type Tokens } from '../backend-cloudflare/index.ts'
import { mcp } from '../mcp/index.ts'
import type { AlarmStorage } from '../scheduler/alarm.ts'
import { board } from '../server/index.default.ts'
import { misconfigured } from './config.ts'
import { web } from './web.ts'

/** The Worker's bindings, as `wrangler.jsonc` names them. */
export type BoardEnv = {
  BOARD: { getByName(name: string): { fetch(request: Request): Promise<Response> } }
  FILES: R2Files
  /** Where the board's API is, `https://board.example.com/api/board`. */
  BOARD_URL: string
  /** A secret, `wrangler secret put BOARD_ADMIN_TOKEN`: you, and who makes everyone else's token. */
  BOARD_ADMIN_TOKEN: string
}

/** The board: one object, with its log, tables, tokens, and timers in its own SQLite. */
export class BoardObject extends DurableObject<BoardEnv> {
  #backend: CloudflareBackend
  #tokens: Tokens
  #board: (request: Request) => Promise<Response>
  #mcp: (request: Request) => Promise<Response>
  #web: (request: Request) => Promise<Response>
  #api: string

  constructor(ctx: { storage: AlarmStorage }, env: BoardEnv) {
    super(ctx as never, env)
    const url = env.BOARD_URL
    this.#backend = cloudflare({ storage: ctx.storage, blob: r2(env.FILES) })
    this.#tokens = tokens(ctx.storage, { adminToken: env.BOARD_ADMIN_TOKEN })
    this.#board = board({ url, backend: this.#backend, authenticate: this.#tokens.authenticate }).fetch
    this.#mcp = mcp({ url, fetch: this.#board })
    this.#web = web({ url, fetch: this.#board })
    this.#api = new URL(url).pathname.replace(/\/+$/, '')
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url)
    if (pathname === '/mcp') return this.#mcp(request)
    if (pathname === this.#api || pathname.startsWith(`${this.#api}/`)) return this.#board(request)
    return (await this.#tokens.fetch(request)) ?? this.#web(request)
  }

  alarm(): Promise<void> {
    return this.#backend.alarm()
  }
}

export default {
  // Asked here, before the object: one that throws as it starts loses its alarm.
  async fetch(request: Request, env: BoardEnv): Promise<Response> {
    const message = misconfigured(env)
    if (message !== null) return Response.json({ error: { code: 'misconfigured', message } }, { status: 500 })
    return env.BOARD.getByName('main').fetch(request)
  },
}
