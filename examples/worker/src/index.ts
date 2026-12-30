import { DurableObject } from 'cloudflare:workers'
import { board } from 'cf-board'
import { cloudflare, r2, type CloudflareBackend } from 'cf-board/backend-cloudflare'
import { mcp } from 'cf-board/mcp'

type Env = { BOARD: DurableObjectNamespace<BoardObject>; FILES: R2Bucket; BOARD_URL: string; BOARD_TOKEN: string }

export class BoardObject extends DurableObject<Env> {
  #backend: CloudflareBackend
  #board: { fetch(request: Request): Promise<Response> }
  #mcp: (request: Request) => Promise<Response>

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.#backend = cloudflare({ storage: ctx.storage, blob: r2(env.FILES) })
    this.#board = board({
      url: env.BOARD_URL,
      backend: this.#backend,
      authenticate: async (request) =>
        env.BOARD_TOKEN && request.credential === env.BOARD_TOKEN ? { id: 'site:user:me', kind: 'person', handle: 'me' } : null,
    })
    this.#mcp = mcp({ url: env.BOARD_URL, fetch: this.#board.fetch })
  }

  fetch(request: Request) {
    if (new URL(request.url).pathname === '/mcp') return this.#mcp(request)
    return this.#board.fetch(request)
  }

  alarm() {
    return this.#backend.alarm()
  }
}

export default {
  fetch: (request, env) => env.BOARD.getByName('main').fetch(request),
} satisfies ExportedHandler<Env>
