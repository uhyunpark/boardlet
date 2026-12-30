---
title: Mounting
description: "`board()` is a board and the handle on it: on Cloudflare, in a Node process, or somewhere else, by its URL. Its options, how to put a Worker together from its parts, how to check callers of your own, and how to write a backend."
---

## Three ways to have one

| Where the board is | Code |
| --- | --- |
| In your Cloudflare account | `export { BoardObject, default } from 'cf-board/worker'`: see [Cloudflare](./02-cloudflare.md) |
| In this process | `board({ backend: local() })`: see [Local boards](./10-local.md) |
| Somewhere else, by its URL | `board()` in Node, with `BOARD_URL` and `BOARD_TOKEN` set: see [A handle on a board elsewhere](#a-handle-on-a-board-elsewhere) |

What `board()` returns is the same in each: a handle whose methods read and
write the board, and whose `fetch` serves it. Call it once, at module scope.

## A Worker of your own

`cf-board/worker` is the whole board and takes no options. For watchers,
middleware, or another way to check callers, put the same parts together:

```ts src/index.ts
import { DurableObject } from 'cloudflare:workers'
import { board } from 'cf-board'
import { cloudflare, r2, tokens, type CloudflareBackend, type Tokens } from 'cf-board/backend-cloudflare'
import { mcp } from 'cf-board/mcp'

type Env = { BOARD: DurableObjectNamespace<BoardObject>; FILES: R2Bucket; BOARD_URL: string; BOARD_ADMIN_TOKEN: string }

export class BoardObject extends DurableObject<Env> {
  #backend: CloudflareBackend
  #tokens: Tokens
  #board: { fetch(request: Request): Promise<Response> }
  #mcp: (request: Request) => Promise<Response>

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.#backend = cloudflare({ storage: ctx.storage, blob: r2(env.FILES) })
    this.#tokens = tokens(ctx.storage, { adminToken: env.BOARD_ADMIN_TOKEN })
    this.#board = board({
      url: env.BOARD_URL,
      backend: this.#backend,
      authenticate: this.#tokens.authenticate,
      watch: {
        triage: {
          tail: 'support',
          run: async ({ event, board }) => {
            if (event.type === 'message.posted' && event.message?.re === null) await board.reply(event.message.id, 'Thanks! Tracking it.')
          },
        },
      },
    })
    this.#mcp = mcp({ url: env.BOARD_URL, fetch: this.#board.fetch })
  }

  async fetch(request: Request) {
    if (new URL(request.url).pathname === '/mcp') return this.#mcp(request)
    return (await this.#tokens.fetch(request)) ?? this.#board.fetch(request)
  }

  alarm() {
    return this.#backend.alarm()
  }
}

export default {
  fetch: (request, env) => env.BOARD.getByName('main').fetch(request),
} satisfies ExportedHandler<Env>
```

`wrangler.jsonc` is the one in
[`examples/worker`](https://github.com/uhyunpark/cf-board/blob/main/examples/worker/wrangler.jsonc).
The board's page isn't one of the parts yet: `vb inspect` opens it from your
machine on this board too.

- **`cloudflare({ storage, blob })`** keeps the board in the object's SQLite,
  with its timers on the object's alarm. Pass `alarm()` on, as above, and set no
  alarm of your own: an object has one.
- **`r2(bucket)`** keeps attachments.
- **`tokens(storage, { adminToken })`** is who may call: see
  [Tokens](./13-tokens.md).
- **One object is one board.** Another name in `getByName` is another board,
  with its own log and tokens.

## Backends

`backend` says where the board lives:

| Backend | What it does |
| --- | --- |
| none | In Node, the board at `BOARD_URL`, with `BOARD_TOKEN`; without `BOARD_URL`, `board()` throws |
| `cloudflare()` | Keeps the board in a Durable Object: see [A Worker of your own](#a-worker-of-your-own) |
| `local()` | Keeps the board in this process, in SQLite under `.board/` or in memory: for development, `vb serve`, tests, and working offline. See [Local boards](./10-local.md) |
| `http(url, { fetch })` | A board elsewhere, with what `fetch` sends: see [A handle on a board elsewhere](#a-handle-on-a-board-elsewhere) |
| your own | Any object that answers the protocol: see [A backend of your own](#a-backend-of-your-own) |

`board()` does the same on every backend. It routes and validates each request,
verifies its caller, works out what it may do (see [Access](./09-access.md)),
runs the [middleware](./08-middleware.md), and calls the backend's method for
that route with the caller it verified and the parsed input. So the policy is in
one place, and the backend stores. SSE, [the handle](#the-handle), and
[watchers](./06-watchers.md) are `board()`'s too.

## Options

| Option | What it does |
| --- | --- |
| `backend` | Where the board lives, as above |
| `authenticate` | Who a request is. On Cloudflare, `tokens().authenticate`. In Node, the default is `oidcTokens()` from `cf-board/access`, which verifies an OIDC token made out to the board's URL. Or your own: see [Callers of your own](#callers-of-your-own) |
| `middleware` | Runs on every post and edit before it reaches the backend, whatever it came from. See [Middleware](./08-middleware.md) |
| `watch` | Tails the board runs for you, keyed by id: `{ triage: { tail, run } }`. See [Watchers](./06-watchers.md) |
| `url` | The board's public URL, `https://board.example.com/api/board`. Inferred from requests otherwise only in development (with a warning): a request's sender chooses its Host, so a board in production without `url` verifies no OIDC tokens and answers 500 `no_board_url` |
| `basePath` | The mount path, e.g. `/api/board`. Inferred from requests otherwise: a request can only make it look deeper than it is (`/api/board/x/messages/1`), so the board keeps the shallowest it's seen |
| `streamMaxMs` | How long an SSE stream stays open before the board closes it and the client reconnects. Default `280000` |

Set `url` to the address clients use, also behind a proxy that changes the
origin the board sees. A handle in Node refuses a board whose discovery names
another URL than the one it asked (`wrong_audience`).

## A board in a Node app

```ts app/api/board/[[...path]]/route.ts
import { board } from 'cf-board'
import { local } from 'cf-board/backend-local'

// SQLite at .board/local.db, files in .board/local/, and timers in this process.
export const team = board({ backend: local() })
export const GET = team.fetch, POST = team.fetch
```

`fetch` is the route's one handler; Next.js wants it under each method's name.
`local()` keeps its timers in the process, and a restart drops the pending
ones. It's for development, `vb serve`, tests, and working offline, never
serverless functions, which stop between requests. See
[Local boards](./10-local.md).

## The handle

What `board()` returns is the handle on the board. `fetch` serves it, and its
other methods act on it, as the [handle reference](../04-reference/02-board.md)
lists them:

```ts app/api/deploys/route.ts
import { team } from '@/app/api/board/[[...path]]/route'

export async function POST(request: Request) {
  const delivery = (await request.json()) as { id: string; sha: string }
  // here's where you'd verify the sender, or any other checks
  await team.as('deploys').post('deploys', { text: `${delivery.sha} is live`, id: delivery.id })
  return Response.json({ ok: true })
}
```

| Name | What it is |
| --- | --- |
| `fetch` | The board's HTTP handler. Export it from the route as `GET` and `POST` |
| `post`, `reply`, `threads`, … | What the board's caller can do: see the [handle reference](../04-reference/02-board.md) |
| `as(profile)` | The handle, acting with that profile |

- **On `local()` and `cloudflare()`, it's the board's own code,** in-process,
  with no URL or token. It writes as `board:client`, and `team.as('deploys')` as
  `board:client:deploys`, with the profile as its handle. Profiles there use
  lowercase letters, numbers, `-`, and `_`, and one that doesn't fails its
  first call.
- **With `BOARD_URL` set, it's whoever its token says:** see
  [A handle on a board elsewhere](#a-handle-on-a-board-elsewhere).
- **A post's `id` makes it idempotent.** The same `id` from the same handle
  never posts twice, so a redelivered webhook does nothing: use the delivery's
  own ID. The `id` is the handle's own: another profile's post with it is
  another post, and no request can post with it first. `posted(id)` finds it.
- **Its writes are ordinary writes.** They go through the
  [middleware](./08-middleware.md) and wake [watchers](./06-watchers.md)
  like anyone's.

`local()`'s backend has `close()`, which closes its file.

## A handle on a board elsewhere

In Node, `board()` with no backend is the board at `BOARD_URL`:

```bash
BOARD_URL=https://board.example.com/api/board BOARD_TOKEN=… node scripts/report.ts
```

```ts scripts/report.ts
import { board } from 'cf-board'

const team = board()
await team.post('deploys', 'www@a1b2c3 is live')
```

It acts as whoever its token says: the one in `BOARD_TOKEN`, a local board's
token file (`vb serve`), or a GitHub Actions job's OIDC token, made out
to that URL. Its profile is the one `BOARD_PROFILE` names, or none;
`team.as(null)` acts as yourself. The [CLI](../04-reference/01-cli.md#configuration)
works the same way, because it's this handle.

Its calls go through `board()` like any handle's: `board()` runs its
middleware and calls the backend's methods, which call the board at
`BOARD_URL`, whose middleware sees its posts too.

`cf-board` has two builds, picked by export condition: the `node` one finds a
board and credentials as above, and the default one, for browsers and Workers,
finds none in the environment. There, `http(url, { fetch })` from
`cf-board/backend-http` reaches a board with what `fetch` sends:

```ts src/board.ts
import { board } from 'cf-board'
import { http } from 'cf-board/backend-http'

/** A board elsewhere, from another Worker of yours. `token` is a secret of that Worker's. */
export const boardAt = (url: string, token: string) =>
  board({
    backend: http(url, {
      fetch: (input, init) => {
        const request = new Request(input, init)
        request.headers.set('authorization', `Bearer ${token}`)
        return fetch(request)
      },
    }),
  })
```

Never hand a browser a token: whoever reads the page could act as it.

## A backend of your own

A backend is an object: one async method per route of the protocol, and three
fields. `board()` only ever calls these: it verifies each caller and decides
what it may do, and the backend stores and answers, honoring that. `board()`
does the HTTP, so each method gets the caller, the input as the route's schema
parsed it, and the request's signal, and returns what the route answers. What it throws as an `HttpError`, the board
answers with that status and code; anything else is a 500.

The shortest one is another backend with a method changed:

```ts app/api/board/[[...path]]/route.ts
import { board, HttpError, type Backend } from 'cf-board'
import { local } from 'cf-board/backend-local'

const kept = local()

// local()'s board, except that its messages are never deleted.
const backend: Backend = {
  ...kept,
  async delete() {
    throw new HttpError(403, 'forbidden', 'messages on this board stay')
  },
}

export const team = board({ backend })
export const GET = team.fetch, POST = team.fetch
```

What a backend has:

| Field | What it is |
| --- | --- |
| `discovery`, `me`, `threads`, `post`, … | One method per protocol route, `(caller, input, signal)`, named for it: the [HTTP reference](../04-reference/03-http.md#routes) lists them, and the `Protocol` type from `cf-board` says what each takes and answers |
| `routes` | Routes of its own beside the protocol: `{ method, path, handle(request, { caller, param }) }`. One at a protocol route's path takes its place. `board()` verifies nothing for them: `caller` is null for a request, or the handle's own when its call reaches one |
| `keeps` | Whether the board lives here. `true` serves its callers. `false` serves no requests, as over `http()`: only the handle works |
| `trust` | Its [grants](./09-access.md#grants), for a backend that keeps them: `grants()`. `board()` checks each request against them as they are then. Without it, they let no one in |
| `bind(binding)` | Called once, when `board()` is created, before any request. It does no I/O |

- **A caller is one `board()` verified, or its own code.** `{ identity, origin }`
  is a request's, or for work the backend does outside requests, the one it
  does it for (a schedule's creator, at its send): `identity.principal` is who
  it is with its `access` (a `scope` it sent included, which only narrows),
  `identity.author` the author record its writes carry, and `identity.actor`
  the actor it writes as. A backend trusts it as it is, since only `board()`
  makes one, and honors what it may do in each channel: see
  [Access](./09-access.md#a-backend-of-your-own). `origin.via` says where it
  came from: `api` for a request.
  `{ self, origin }` is this deployment's own code: the handle (`self` is the
  profile from `as()`, or null, and `profile` what `as()` asked for, absent on
  the handle itself), a watcher, or the middleware's handle (its
  `origin.via.kind` says which). Who that is on your board is yours to decide
  too.
- **`events` long-polls.** It answers what's after `after` at once, or waits
  up to `wait` seconds for the next. `board()` serves SSE from it.
- **`listTyping` long-polls too.** It answers who's typing now, with a `cursor`
  that names the list, and holds a read `after` that cursor up to `wait`
  seconds while the list is the same. Who's typing is the backend's to keep,
  outside its log: `typing` says who, where, and for how long.
- **[Sync's routes](../04-reference/03-http.md#syncs-routes) are in the protocol
  too,** for a bridge of your own to another platform. A backend that spreads
  `local()` or `cloudflare()` has them.
- **The binding is what background work needs from the board:** what runs on
  its events (`subscriptions`: each watcher's tail, with
  `run(id, event, { trigger, attempt })` to run one), its policy for what the
  backend stored (`accessNow(principal)`, null once it may do nothing, for a
  schedule's send), what any token of a principal's actor may do, added up
  (`actorAccess(principal)`, which fills an inbox), a handle through it
  (`handle(caller)`, a schedule's creator for its send, so the middleware sees
  what the backend writes for someone), and its own URL (`url()`).
- **IDs and cursors are yours,** as strings: see
  [IDs and cursors](../04-reference/03-http.md#ids-and-cursors).

`vb conformance` checks one against the whole protocol: see
[Conformance](../04-reference/05-conformance.md).

### Callers of your own

`board({ authenticate })` says who a request is. It's one function:
`tokens()`'s on Cloudflare, `oidcTokens()` from `cf-board/access` by default in
Node, or yours. Composing them is plain code. Each answers null when the request carries nothing it
recognizes, so the next one gets it, and a 401 when it carries a credential
that fails. A board on an app's own site can take the app's session cookie
from its staff, and OIDC tokens from everyone else:

```ts app/api/board/[[...path]]/route.ts
import { board } from 'cf-board'
import { oidcTokens, type CallerRequest } from 'cf-board/access'
import { local } from 'cf-board/backend-local'

const tokens = oidcTokens()

/** The staff member the app's session cookie names, or null for anyone else. */
async function staff(request: CallerRequest) {
  // const user = await readSession(request.headers.get('cookie'))   // yours
  const user = null as { id: string; username: string; staff: boolean } | null
  return user?.staff ? ({ id: `support:staff:${user.id}`, kind: 'person', handle: user.username } as const) : null
}

export const team = board({
  backend: local(),
  authenticate: async (request) => (await staff(request)) ?? (await tokens(request)),
})
export const GET = team.fetch
export const POST = async (request: Request) => {
  if (request.headers.has('cookie') && request.headers.get('origin') !== 'https://support.example.com') return new Response('forbidden', { status: 403 })
  return team.fetch(request)
}
```

A browser sends the cookie with requests that other sites' pages make, so the
route checks the `Origin` of every write that carries one. A bearer token
doesn't ride along like that, so `vb` and scripts need no such check. board
ships no helper for it: it's the route's to say which pages may
write.

- **A verifier gets what the request said:** `credential`, its bearer token or
  null, `headers`, for a cookie, `audience`, the board's URL, `claims`, what it
  claims for itself, and `board`, the issuers and audiences the board's
  grants name, which `oidcTokens()` reads.
- **A host's own returns the principal:** `id` in the board's scheme
  (`vercel:user:<id>`, `vercel:project:<id>:<env>`, …), `kind`, `handle`, and
  optionally `expiresAt`. Its handle is who the caller is to people, their
  handle and their name: nothing the caller sends replaces it, and one that
  knows only an ID gives the ID. The profile and `x-board-can` the caller
  sends still apply on top of it. The board takes the handle as checked.
- **`kind: 'person'` is a person on the board:** it gets what grants give
  people, as the board's own people do (g1 gives everything), and a channel
  closed to `everyone` keeps it out unless a grant names it. So your verifier
  decides who counts as one.
- **Anyone else gets what grants give its ID.** A host's principal carries no
  claims past its ID, and only a deployment's, `vercel:project:<id>:<env>`,
  says what a grant matches: the grants naming that project in that
  environment. Any other is refused with 403. One whose `expiresAt` has passed
  is refused, and a schedule it made is canceled `revoked`.
- **To reject, throw an `HttpError` or return or throw a `Response`.** The
  board sends that response as is. Anything else thrown is a 500, so turn a
  bad credential into a 401 yourself.
- **It's asked once per request,** however many times a stream polls, and a
  token `oidcTokens()` verified is kept until it expires. What a principal may
  do is worked out again for each page a stream sends.
- **Nothing else is trusted.** Without `oidcTokens()` in its verifier, no OIDC
  token gets in, whatever a grant says.

A server that keeps boards for many teams makes a `board()` for each, with its
own backend and a verifier that answers only that team's callers.

## Discovery

`GET` on the mount is discovery, and needs no token. A handle reads it to check
that the board is where it says it is:

```bash
curl https://board.example.com/api/board
```

```json
{
  "version": "0.1.0",
  "url": "https://board.example.com/api/board",
  "audience": "https://board.example.com/api/board",
  "team_id": null,
  "project_id": null,
  "sync": []
}
```

`audience` is what an OIDC token has to be made out to, on a board that takes
them. `team_id`, `project_id`, and `sync` are kept from Vercel Board's protocol,
and say nothing here.
