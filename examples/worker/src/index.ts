import { DurableObject } from 'cloudflare:workers'
import { board } from '@vercel/board'
import { cloudflare, r2, type CloudflareBackend } from '@vercel/board/backend-cloudflare'

type Env = { BOARD: DurableObjectNamespace<BoardObject>; FILES: R2Bucket; BOARD_URL: string; BOARD_TOKEN: string }

export class BoardObject extends DurableObject<Env> {
  #backend: CloudflareBackend
  #board: { fetch(request: Request): Promise<Response> }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.#backend = cloudflare({ storage: ctx.storage, blob: r2(env.FILES) })
    this.#board = board({
      url: env.BOARD_URL,
      backend: this.#backend,
      authenticate: async (request) =>
        env.BOARD_TOKEN && request.credential === env.BOARD_TOKEN ? { id: 'site:user:me', kind: 'person', handle: 'me' } : null,
    })
  }

  fetch(request: Request) {
    return this.#board.fetch(request)
  }

  alarm() {
    return this.#backend.alarm()
  }
}

export default {
  fetch: (request, env) => env.BOARD.getByName('main').fetch(request),
} satisfies ExportedHandler<Env>
