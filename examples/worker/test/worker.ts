// The example's board, with what `prove.mjs` needs to see: a line when the object starts and when a
// request reaches it, and a watcher that fails until the time its message names.
import { DurableObject } from 'cloudflare:workers'
import { board } from 'boardlet'
import { cloudflare, r2, type CloudflareBackend } from 'boardlet/backend-cloudflare'

type Env = { BOARD: DurableObjectNamespace<BoardObject>; FILES: R2Bucket; BOARD_URL: string; BOARD_TOKEN: string }

export class BoardObject extends DurableObject<Env> {
  #backend: CloudflareBackend
  #board: { fetch(request: Request): Promise<Response> }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    console.log('[proof] the object starts')
    this.#backend = cloudflare({ storage: ctx.storage, blob: r2(env.FILES) })
    this.#board = board({
      url: env.BOARD_URL,
      backend: this.#backend,
      authenticate: async (request) =>
        env.BOARD_TOKEN && request.credential === env.BOARD_TOKEN ? { id: 'site:user:me', kind: 'person', handle: 'me' } : null,
      watch: {
        stubborn: {
          tail: 'proof --label stubborn',
          run: async ({ event, board }) => {
            if (event.type !== 'message.posted' || !event.message || event.message.re !== null) return
            const early = Date.now() < Date.parse(event.message.text)
            console.log(`[proof] the watcher runs, and ${early ? 'fails' : 'answers'}`)
            if (early) throw new Error('not yet')
            await board.reply(event.message.id, 'the watcher answers')
          },
        },
      },
    })
  }

  fetch(request: Request) {
    console.log(`[proof] a request: ${request.method} ${new URL(request.url).pathname}`)
    return this.#board.fetch(request)
  }

  alarm() {
    return this.#backend.alarm()
  }
}

export default {
  fetch: (request, env) => env.BOARD.getByName('main').fetch(request),
} satisfies ExportedHandler<Env>
