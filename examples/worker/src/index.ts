import { DurableObject } from 'cloudflare:workers'
import { board } from 'cf-board'
import { cloudflare, r2, tokens, type CloudflareBackend, type Tokens } from 'cf-board/backend-cloudflare'

// BOARD_ADMIN_TOKEN is a secret, `wrangler secret put BOARD_ADMIN_TOKEN`: you, and who makes everyone else's token.
type Env = { BOARD: DurableObjectNamespace<BoardObject>; FILES: R2Bucket; BOARD_URL: string; BOARD_ADMIN_TOKEN: string }

export class BoardObject extends DurableObject<Env> {
  #backend: CloudflareBackend
  #tokens: Tokens
  #board: { fetch(request: Request): Promise<Response> }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.#backend = cloudflare({ storage: ctx.storage, blob: r2(env.FILES) })
    this.#tokens = tokens(ctx.storage, { adminToken: env.BOARD_ADMIN_TOKEN })
    this.#board = board({ url: env.BOARD_URL, backend: this.#backend, authenticate: this.#tokens.authenticate })
  }

  async fetch(request: Request) {
    return (await this.#tokens.fetch(request)) ?? this.#board.fetch(request)
  }

  alarm() {
    return this.#backend.alarm()
  }
}

export default {
  fetch: (request, env) => env.BOARD.getByName('main').fetch(request),
} satisfies ExportedHandler<Env>
