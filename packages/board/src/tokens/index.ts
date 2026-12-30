// `tokens()`: who may use a board in a Durable Object, one secret for each caller, kept beside the
// board and managed at `/api/tokens` with the admin's.
import { z } from 'zod'
import type { CallerRequest, Principal } from '../server/auth.ts'
import { badRequest, forbidden, HttpError, json, notFound, toErrorResponse, unauthorized } from '../server/errors.ts'
import type { DurableStorage } from '../store/durable-sqlite.ts'
import { ADMIN_NAME, principalId, TOKEN_ROLES, tokenStore, type TokenRole, type TokenRow } from './store.ts'

export type { TokenRole } from './store.ts'

export type TokensOptions = {
  /** The owner's own secret, from the Worker's: it may do everything, and it alone manages tokens. Without one, no one does. */
  adminToken?: string | undefined
}

/** A token as the board shows it: never its secret, which it doesn't have. */
export type TokenView = {
  name: string
  role: TokenRole
  /** Who it is on the board. */
  principal: string
  createdAt: string
  /** To within a few minutes. Null until it's used. */
  lastUsedAt: string | null
}

export type Tokens = {
  /** For `board({ authenticate })`: null for a secret that's no one's, a revoked one included. */
  authenticate(request: Pick<CallerRequest, 'credential'>): Promise<Principal | null>
  /** `/api/tokens`: the admin's `GET`, `POST { name, role? }`, and `DELETE /:name`. Null for any other path. */
  fetch(request: Request): Promise<Response | null>
}

const PATH = '/api/tokens'
/** How stale `lastUsedAt` may be: a write for each request would cost more than the request. */
const USED_EVERY_MS = 5 * 60_000
const BODY_MAX = 4096

/** `owner` is the admin's, and `me` is what a filter calls whoever asks. */
const RESERVED = [ADMIN_NAME, 'me']
const Name = z
  .string()
  .max(40, 'a name is at most 40 characters')
  .regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/, 'a name is lowercase letters and digits, with single hyphens between, like claude-mac')
  .refine((name) => !RESERVED.includes(name), `${RESERVED.join(' and ')} are reserved: pick another name`)
const Create = z.strictObject({ name: Name, role: z.enum(TOKEN_ROLES, `a role is ${TOKEN_ROLES.join(', ')}`).default('agent') })

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** Whether two digests are the same, in time that doesn't say how far they agree. */
function same(a: string, b: string): boolean {
  let differ = a.length ^ b.length
  for (let at = 0; at < a.length; at++) differ |= a.charCodeAt(at) ^ b.charCodeAt(at)
  return differ === 0
}

/** `cfb_` and 32 random bytes: the prefix lets a secret scanner tell what it found. */
function newSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return `cfb_${btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`
}

const view = (row: TokenRow): TokenView => ({
  name: row.name,
  role: row.role,
  principal: principalId(row.name, row.role),
  createdAt: new Date(row.created_at).toISOString(),
  lastUsedAt: row.used_at === null ? null : new Date(row.used_at).toISOString(),
})

/**
 * A board's callers, each by a token of its own. Give `board()` its `authenticate`, on a
 * `cloudflare()` backend with the same `storage`: the backend reads there what each may do.
 */
export function tokens(storage: DurableStorage, { adminToken }: TokensOptions = {}): Tokens {
  const store = tokenStore(storage)
  const admin = adminToken ? sha256(adminToken) : null

  /** Who a secret is: the admin, a token's row, or null. */
  async function whose(credential: string | null): Promise<'admin' | TokenRow | null> {
    if (!credential) return null
    const hash = await sha256(credential)
    if (admin && same(hash, await admin)) return 'admin'
    return store.byHash(hash) ?? null
  }

  async function create(request: Request): Promise<Response> {
    const text = await request.text()
    if (text.length > BODY_MAX) throw new HttpError(413, 'too_large', 'the request body is too large')
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      throw badRequest('request body is not valid JSON')
    }
    const { name, role } = Create.parse(body)
    const secret = newSecret()
    const made = store.create(name, role, await sha256(secret), Date.now())
    if (!made) throw new HttpError(409, 'token_exists', `there's a token named ${name} already`, { hint: 'Revoke it first to give it a new secret.' })
    return json({ token: view(made), secret }, 201)
  }

  /** A name needs no decoding: what a URL would escape is in none. */
  function revoke(name: string): Response {
    const gone = store.revoke(name)
    if (!gone) throw notFound('no token has that name', 'token_not_found')
    return json({ token: view(gone) })
  }

  async function manage(request: Request, rest: string): Promise<Response> {
    if (!admin) throw new HttpError(501, 'no_admin_token', 'this board has no admin token, so no one manages its tokens', { hint: "Set the Worker's BOARD_ADMIN_TOKEN secret." })
    const caller = await whose(/^Bearer +(\S+) *$/i.exec(request.headers.get('authorization') ?? '')?.[1] ?? null)
    if (caller === null) throw unauthorized('missing or unknown bearer token')
    // An owner's token included: one that leaks can't make others that outlive it.
    if (caller !== 'admin') throw forbidden("only the board's admin token manages tokens")
    if (rest === '' && request.method === 'GET') return json({ tokens: store.list().map(view) })
    if (rest === '' && request.method === 'POST') return create(request)
    if (rest !== '' && request.method === 'DELETE') return revoke(rest)
    throw new HttpError(405, 'method_not_allowed', rest === '' ? `${PATH} takes GET and POST` : `${PATH}/:name takes DELETE`)
  }

  return {
    async authenticate({ credential }) {
      const caller = await whose(credential)
      if (caller === null) return null
      if (caller === 'admin') return { id: principalId(ADMIN_NAME, 'owner'), kind: 'person', handle: ADMIN_NAME, expiresAt: null }
      const now = Date.now()
      if (caller.used_at === null || now - caller.used_at >= USED_EVERY_MS) store.used(caller.name, now)
      return { id: principalId(caller.name, caller.role), kind: caller.role === 'owner' ? 'person' : 'deployment', handle: caller.name, expiresAt: null }
    },
    async fetch(request) {
      const path = new URL(request.url).pathname.replace(/\/+$/, '')
      if (path !== PATH && !path.startsWith(`${PATH}/`)) return null
      const response = await manage(request, path.slice(PATH.length + 1)).catch(toErrorResponse)
      // A new token's answer holds its secret.
      response.headers.set('cache-control', 'no-store')
      return response
    },
  }
}
