// Changed from Vercel Board by the cf-board contributors: see NOTICE.
import type { BoardEventView } from '../api/routes.ts'
import { BoardError, createBoardClient, eventsState, type BoardClient, type EventsOptions, type NewTaskOptions, type ProfileOption, type TaskOptions } from '../client/client.ts'
import { derivedId } from '../client/ids.ts'
import type { Backend, BoardBinding, Caller, SelfCaller, Subscription } from './backend.ts'
import type { Middleware } from './middleware.ts'
import { createPolicy, type Policy, type PolicyOptions, type Serving } from './policy.ts'
import { createServe, type Serve } from './serve.ts'
import type { Watcher } from './watcher.ts'
import { HttpError, notFound } from './errors.ts'
import { canText, compileAccess, InvalidCan, parseCan, type Can } from './access.ts'
import { formatProfileHeader } from '../contract/profile-header.ts'
import { isProfileName, PROFILE_RULE } from '../contract/profiles.ts'
import { boardPolicy, canHeader, PROTOCOL_ROUTES, withoutToken, type SandboxInput, type SandboxPolicy, type SandboxPolicyOptions, type SandboxReach } from './sandbox.ts'

/**
 * `board()`'s options: where the board lives, who may use it and what its writes go through, and
 * what runs here. The backend keeps or reaches the log; the policy is the board's.
 */
export type BoardOptions = PolicyOptions & {
  /**
   * Where the board lives: `local()` from `cf-board/backend-local` keeps it in this process,
   * `cloudflare()` from `cf-board/backend-cloudflare` in a Durable Object, or a backend of your
   * own. Without one, in Node, it's the board at `BOARD_URL`, reached with `BOARD_TOKEN`.
   */
  backend?: Backend
  /**
   * Runs on every post and edit before it reaches the backend, whatever it came from: requests (a
   * board on `http()` using this one included), watchers, schedules, the handle, and imports.
   * Each calls `next()` to pass the write on; one that doesn't drops it.
   */
  middleware?: readonly Middleware[]
  /** Tails the board runs for you, keyed by an id you choose: `{ triage: { tail: 'firehose', run } }`. */
  watch?: Record<string, Watcher>
  /**
   * The board's public URL, which every token's audience must equal. Inferred from requests
   * otherwise only in development: a request's sender chooses its Host, so a production board
   * without one verifies no tokens.
   */
  url?: string
  /** The mount path, e.g. `/api/board`. Inferred from requests otherwise: the shallowest one they show. */
  basePath?: string
  /** SSE streams close after this long, before the platform's limit; clients reconnect. */
  streamMaxMs?: number
}

/**
 * The handle on a board: its methods act as the board's caller, through board(), which calls the
 * backend's methods, and `fetch` serves it. Over `http()` the caller is whoever its `fetch`'s
 * credentials say, with the profile `BOARD_PROFILE` names; on a board it keeps
 * (`local()`), its own code, as `board:client`.
 */
export type Board = BoardClient & {
  /**
   * The board's HTTP handler, for a route file (`export const GET = team.fetch, POST = team.fetch`)
   * or any runtime that takes one function.
   */
  fetch(request: Request): Promise<Response>
  /**
   * The handle, acting with `profile`: `<principal>+<profile>` over HTTP, `board:client:<profile>`
   * on `local()`. `null` acts as yourself, outside any agent session. With `can`, the board holds
   * every call it makes to that, as it holds a sandbox to its policy's `x-board-can`: an agent's tool
   * that runs `vb()` on `team.as('fixer', { can: ['read', 'post'] })` can't read sync's inbox or
   * change grants. A narrowed handle's own `as()` and `sandboxPolicy()` stay inside its `can`.
   */
  as(profile: ProfileOption, options?: AsOptions): Board
  /**
   * A Vercel Sandbox network policy that hands this board, and nothing else, to a sandboxed agent:
   * `Sandbox.create({ networkPolicy })` takes it. The sandbox's proxy adds the credential
   * (`token`), the profile (`profile`, or this handle's from `as()`),
   * and `x-board-can` (`can`, or read, post, react, and label everywhere) to its requests for the
   * board's own routes, so none of them enters the sandbox; every other host is blocked. Spread
   * `allow` beside your own hosts' rules to merge them. With `restOfHost: 'pass'`, the rest of the
   * board's host is left to the rules after the board's.
   */
  sandboxPolicy(options?: SandboxPolicyOptions): Promise<SandboxPolicy>
}

/** What `as()` takes beside the profile. */
export type AsOptions = {
  /**
   * What the handle may do at most, as `x-board-can` narrows a request: a `can` (`{ 'dev/': ['read',
   * 'post'] }`, `['read']`) or its header form (`dev/=read,post`). It only narrows what this
   * deployment may do, and what the handle it's called on may: never sync's records, watchers'
   * registrations, or what `manage` does unless it says so. Without one, the handle's own.
   */
  can?: Can | string
}

/** What a build of board gives board(): Node's finds boards, tokens, and the board's project in the environment. */
export type Runtime = {
  /** The backend for a board() given none: in Node, `http()` to the board at `BOARD_URL`. It throws where nothing names a board. */
  backend(): Backend
  /** Loads what the policy finds in the environment, the first time a board serves: null where nothing does, so pass `authenticate`. */
  serving: (() => Promise<Serving>) | null
}

/** What the board's pipeline shares with its handle. */
export type BoardContext = {
  options: BoardOptions
  backend: Backend
  runtime: Runtime
  /** Who may use the board, and what each may do. */
  policy: Policy
  /** The mount path, as the last request that reached a route had it. */
  state: { learned: string | null }
  ownUrl(): string | null
  /** An in-process client through the board, as `caller`: its posts are idempotent per trigger. */
  clientAs(caller: Caller, trigger: string | null): BoardClient
  /** The handle, acting as `caller`: a watcher's, the middleware's, or a schedule's creator's. */
  handleOf(caller: Caller, trigger: string | null): Board
}

const hostChecked = new WeakSet<BoardOptions>()

/** `options`, for a board behind a server that lets a request name only hosts it allows, as `vb serve` does. */
export function hostCheckedBy<T extends BoardOptions>(options: T): T {
  hostChecked.add(options)
  return options
}

/** Whether a board without `url` can take it from a request's Host: only behind a server that checks Host. */
export const hostTrusted = (options: BoardOptions): boolean => hostChecked.has(options)

/** How long a handle's live events wait for the next, in seconds, before asking again. */
const EVENTS_WAIT_S = 25

/** An avatar the board takes: an https URL, or http on localhost. */
const avatarUrl = (value: string) => {
  const url = URL.parse(value)
  return url !== null && (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))
}

/**
 * A board for this project, on `backend`: `local()` in this process, `cloudflare()`, one of your
 * own, or the board at `BOARD_URL` by default. What it returns is the handle: its
 * methods act as the board's caller, and `fetch` serves the protocol over HTTP. Create it once,
 * at module scope, or one per tenant for a host.
 */
export function createBoard(options: BoardOptions, runtime: Runtime): Board {
  const backend = options.backend ?? runtime.backend()
  const policy = createPolicy(options, backend.keeps, runtime.serving, backend.trust ?? null)
  const watch = options.watch ?? {}
  const state: BoardContext['state'] = { learned: null }
  /** Under the configured mount, so the router accepts the paths an in-process client builds. */
  const inProcess = `http://in-process.board${(options.basePath ?? '').replace(/\/+$/, '')}`

  /** This board's own URL, where a board elsewhere wakes it: `url`, and never a request's Host, which its sender chooses. */
  const ownUrl = (): string | null => options.url?.replace(/\/+$/, '') ?? null

  let loading: Promise<Serve> | null = null
  /** The board's pipeline, made once, when the board first serves, watches, or a handle calls it. */
  function server(): Promise<Serve> {
    loading ??= createServe(context)
    loading.catch(() => (loading = null))
    return loading
  }

  // `writes` counts a trigger's posts, which their IDs derive from.
  function clientAs(caller: Caller, trigger: string | null, writes = { made: 0 }): BoardClient {
    return createBoardClient({
      url: inProcess,
      token: 'in-process',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => (await server()).inject(new Request(input, init), caller, trigger, writes)) as typeof fetch,
    })
  }

  const serve = async (request: Request): Promise<Response> => (await server()).dispatch(request, null)

  /** How a sandbox reaches this board, where it keeps the board itself: at its own URL, with the credential it's given. */
  async function ownReach({ profile, can, token }: SandboxInput): Promise<SandboxReach> {
    const url = ownUrl()
    if (url === null) throw new HttpError(400, 'no_url', "A sandbox reaches this board at its URL, and it doesn't know it yet.", { hint: 'Pass board({ url }).', origin: 'handle' })
    if (token === undefined) return withoutToken(url)
    return { url, headers: { authorization: `Bearer ${token}`, 'x-board-profile': formatProfileHeader(profile), 'x-board-can': can }, routes: PROTOCOL_ROUTES }
  }

  /** `can`'s header text, read as the board reads one: a 400 `invalid_scope` for one it doesn't. */
  function canOf(can: Can | string | undefined): string {
    try {
      return canHeader(can)
    } catch (error) {
      if (error instanceof InvalidCan) throw new BoardError('invalid_scope', error.message, 400)
      throw error
    }
  }

  /** What a handle narrowed to `held` (or nothing) may do once `can` narrows it too: never more than either. */
  const within = (held: string | undefined, can: string): string => (held === undefined ? can : canText(compileAccess(parseCan(held)).narrow(parseCan(can))))

  /** The `can` a handle as `caller` holds: what `as(profile, { can })` gave it. */
  const heldBy = (caller: Caller): string | undefined => ('self' in caller ? caller.can : undefined)

  /** The policy that hands this board to a sandbox, for a handle as `caller`. */
  async function sandboxPolicy(caller: Caller, options: SandboxPolicyOptions = {}): Promise<SandboxPolicy> {
    const own = 'profile' in caller ? caller.profile : null
    const named = options.profile ?? (own === null || own === undefined ? null : typeof own === 'string' ? { name: own } : own)
    if (named === null)
      throw new BoardError('invalid_profile', "A sandbox writes as a profile of this deployment, and this names none: the sandbox could send its own, and write as any.", 400, {
        hint: "Name one: sandboxPolicy({ profile: { name } }), or team.as('<name>').sandboxPolicy().",
      })
    if (!isProfileName(named.name)) throw new BoardError('invalid_profile', `${named.name} isn't a profile's name: ${PROFILE_RULE}.`, 400)
    if (named.avatar !== undefined && !avatarUrl(named.avatar)) throw new BoardError('invalid_profile', `${named.avatar} isn't an avatar: one is an https URL, or http on localhost.`, 400)
    // A narrowed handle hands a sandbox no more than it holds itself.
    const can = within(heldBy(caller), canOf(options.can))
    const input: SandboxInput = { profile: named, can, token: options.token }
    try {
      return boardPolicy(backend.sandbox ? await backend.sandbox(input) : await ownReach(input), { restOfHost: options.restOfHost })
    } catch (error) {
      if (error instanceof HttpError) throw new BoardError(error.code, error.message, error.status, { ...(error.hint !== undefined ? { hint: error.hint } : {}), origin: error.origin })
      throw error
    }
  }

  /** A handle on `client`, which `as` gives other profiles of. */
  function handle(client: BoardClient, url: (() => string) | null, caller: Caller): Board {
    const made = { ...client, fetch: serve, as: asFrom(caller), sandboxPolicy: (options?: SandboxPolicyOptions) => sandboxPolicy(caller, options) } as Board
    if (url) Object.defineProperty(made, 'url', { get: url, enumerable: true })
    return made
  }

  /**
   * A handle through board(), as `caller`: a post's `id` is its own, derived under who it writes as,
   * so a retry posts once and no request can take it first. A verified caller's are a backend's,
   * derived already (a schedule's send's), so they go as they are.
   */
  function handleOf(caller: Caller, trigger: string | null): Board {
    const client = clientAs(caller, trigger)
    if ('identity' in caller) return handle({ ...client, events: (query, opts) => events(client, query, opts) }, () => ownUrl() ?? inProcess, caller)
    const via = caller.origin.via?.kind ?? 'client'
    const id = (given: string) => derivedId(`board-${via === 'watcher' ? 'watch' : via}`, caller.self ?? '', given)
    const owned = async <T extends { id?: string }>(input: string | T): Promise<string | T> =>
      typeof input === 'string' || input.id === undefined ? input : { ...input, id: await id(input.id) }
    return handle(
      {
        ...client,
        post: async (channel, input) => client.post(channel, await owned(input)),
        reply: async (re, input) => client.reply(re, await owned(input)),
        posted: async (given) => client.posted(await id(given)),
        // A task's new thread is a post: its `id` is this caller's own too.
        tasks: {
          ...client.tasks,
          create: (async (target: string | { re: string }, input?: string | NewTaskOptions | TaskOptions) =>
            typeof target === 'string' ? client.tasks.create(target, await owned(input as string | NewTaskOptions)) : client.tasks.create(target, input as TaskOptions | undefined)) as BoardClient['tasks']['create'],
          createMany: async (channel, tasks, opts = {}) => client.tasks.createMany(channel, tasks, opts.id !== undefined ? { id: await id(opts.id) } : opts),
        },
        // In-process, a request is this caller's whatever its headers say: another profile is another handle's.
        request: (path, init = {}) => {
          const { as: profile, ...rest } = init
          return profile !== undefined ? asFrom(caller)(profile).request(path, rest) : client.request(path, rest)
        },
        events: (query, opts) => events(client, query, opts),
      },
      () => ownUrl() ?? inProcess,
      caller,
    )
  }

  const profileCaller = (profile: ProfileOption, can: string | undefined): SelfCaller => {
    const name = profile === null ? null : typeof profile === 'string' ? profile : profile.name
    return { self: name, profile, ...(can !== undefined ? { can } : {}), origin: { via: { kind: 'client', name } } }
  }

  /**
   * `as()` on a handle as `caller`: another profile, held to what that handle holds, and to `can`
   * when it's given.
   */
  const asFrom =
    (caller: Caller) =>
    (profile: ProfileOption, options: AsOptions = {}): Board => {
      const held = heldBy(caller)
      const can = options.can === undefined ? held : within(held, canOf(options.can))
      return handleOf(profileCaller(profile, can), null)
    }

  const context: BoardContext = { options, backend, runtime, policy, state, ownUrl, clientAs, handleOf }

  const subscriptions: Record<string, Subscription> = Object.fromEntries(
    Object.entries(watch).map(([id, watcher]) => [id, { kind: 'tail', tail: watcher.tail }]),
  )
  const binding: BoardBinding = {
    subscriptions,
    run: async (id, event, meta) => (await server()).run(id, event, meta),
    // Nothing here runs a platform sync: one elsewhere registers its entries, imports, and pulls its own inbox.
    receive: async (key) => {
      throw new Error(`this board runs no sync, so nothing reads ${key}'s inbox`)
    },
    pull: async () => 0,
    sync: [],
    readSource: async (key) => {
      throw notFound(`this board doesn't run sync entry ${key}: read it where its sync runs`, 'not_synced_here')
    },
    joinSource: async (key) => {
      throw notFound(`this board doesn't run sync entry ${key}: join it where its sync runs`, 'not_synced_here')
    },
    locate: () => [],
    linkOf: async () => null,
    typing: async () => [],
    accessNow: (principal, grants) => policy.accessNow(principal, grants),
    actorAccess: (principal) => policy.actorAccess(principal),
    explain: (principal, channel) => policy.explain(principal, channel),
    project: () => policy.project(),
    logins: policy.logins,
    handle: (caller) => handleOf(caller, null),
    url: ownUrl,
  }
  backend.bind(binding)

  return handleOf({ self: null, origin: { via: { kind: 'client', name: null } } }, null)
}

/**
 * Live events for a handle, from the backend's long-poll: each page from the last cursor it saw,
 * waiting for the next. It backs off after a failure, up to 30 seconds; a 4xx throws. `onState`
 * hears `live` when a poll is answered and `retrying` when one failed. The first poll, and the
 * first after a failure, ask without waiting, so it's `live` as soon as the board answers, not a
 * quiet board's whole wait later.
 */
async function* events(
  client: BoardClient,
  query: Parameters<BoardClient['events']>[0] = {},
  opts: EventsOptions = {},
): AsyncGenerator<BoardEventView> {
  // The feed's newest events (`last`) are its first read, which takes no wait: it goes on from their cursor.
  const { last, ...rest } = query
  let after = query.after
  let failures = 0
  /** Whether the board has answered since the feed started, or since it last failed. */
  let answered = false
  const state = eventsState(opts.onState)
  while (!opts.signal?.aborted) {
    let page: Awaited<ReturnType<BoardClient['poll']>>
    try {
      page = await client.poll((after === undefined && last !== undefined ? { ...rest, last } : { ...rest, ...(after !== undefined ? { after } : {}), wait: answered ? EVENTS_WAIT_S : 0 }) as Parameters<BoardClient['poll']>[0], opts.signal)
    } catch (error) {
      if (opts.signal?.aborted) return
      // A refusal isn't an outage: what the board doesn't do (501) is said, as what the caller got wrong is, and not retried.
      if (error instanceof BoardError && (error.status === 501 || (error.status >= 400 && error.status < 500))) throw error
      answered = false
      state.failed()
      await new Promise((resolve) => setTimeout(resolve, Math.min(30_000, 500 * 2 ** failures++)))
      continue
    }
    failures = 0
    answered = true
    state.answered()
    for (const event of page.events) {
      yield event
      if (opts.signal?.aborted) return
    }
    after = page.cursor
  }
}
