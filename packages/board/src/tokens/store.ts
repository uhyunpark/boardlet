// What a board keeps of its tokens, in its Durable Object's SQLite, and what they may do, as the
// board's own grants. The backend reads the grants from here and `tokens()` writes the rows, so a
// token's access is there from the moment it's made and gone the moment it's revoked.
import type { StoredGrant } from '../server/auth.ts'
import type { DurableStorage } from '../store/durable-sqlite.ts'

/** `owner`: a person, who may do everything. `agent` reads, posts, reacts, labels, and works tasks. `reader` reads. */
export const TOKEN_ROLES = ['owner', 'agent', 'reader'] as const
export type TokenRole = (typeof TOKEN_ROLES)[number]

/** Who the admin token is. No token may take the name. */
export const ADMIN_NAME = 'owner'

export type TokenRow = { name: string; role: TokenRole; created_at: number; used_at: number | null }

/**
 * Makes the tables. `board_tokens_closed` names whose tokens were revoked, as `closedAs` spells them:
 * every board's first grant lets a person in, and a grant someone made may name an agent, so it takes
 * a record to shut one out of a stream still open, or of a schedule they left.
 * Once for each object: every request reads the tokens.
 */
function ensure(storage: DurableStorage) {
  if (ensured.has(storage)) return
  storage.sql.exec(`create table if not exists board_tokens (
    name text primary key, role text not null, hash text not null unique, created_at integer not null, used_at integer) strict`)
  storage.sql.exec('create table if not exists board_tokens_closed (name text primary key) strict')
  ensured.add(storage)
}
const ensured = new WeakSet<DurableStorage>()

/**
 * The ID a token writes as. It comes from the token's name, so making a revoked name again gives its
 * holder a new secret and the same identity: its messages and tasks stay its own. An agent is a
 * `project` principal, since only a person or a project can be named by a grant and hold access with
 * no token of an issuer's behind it. And a person's default is everything, where a project's is
 * nothing, so an agent whose grant is missing gets in nowhere.
 */
export const principalId = (name: string, role: TokenRole) => (role === 'owner' ? `site:user:${name}` : `vercel:project:${projectOf(name)}:production`)

/** A grant takes a project's ID as `prj_` and letters and digits, so a hyphen is an `X`: names have no capitals, so no two share one. */
const projectOf = (name: string) => `prj_${name.replaceAll('-', 'X')}`

/** Who a revoked token was, as `board_tokens_closed` and a grant name them: an agent's project ID has a `_`, which no owner's name has. */
const closedAs = ({ name, role }: Pick<TokenRow, 'name' | 'role'>) => (role === 'owner' ? name : projectOf(name))

/** Each object's callers with something waiting here, by principal: what a revoke cuts short. */
const waiting = new WeakMap<DurableStorage, Map<string, AbortController>>()

/**
 * Aborts when `principal`'s token is revoked. A read that waits (a stream's next page, `--wait`) was
 * let in before the revoke, and would answer once more after it. One object serves the board, so what
 * waits is all in its memory.
 */
export function untilRevoked(storage: DurableStorage, principal: string): AbortSignal {
  let callers = waiting.get(storage)
  if (!callers) waiting.set(storage, (callers = new Map()))
  let controller = callers.get(principal)
  if (!controller) callers.set(principal, (controller = new AbortController()))
  return controller.signal
}

function cutShort(storage: DurableStorage, principal: string) {
  waiting.get(storage)?.get(principal)?.abort()
  waiting.get(storage)?.delete(principal)
}

export function tokenStore(storage: DurableStorage) {
  ensure(storage)
  const rows = (sql: string, ...values: unknown[]) => storage.sql.exec(sql, ...values).toArray() as unknown as TokenRow[]
  return {
    list: () => rows('select name, role, created_at, used_at from board_tokens order by name'),
    byHash: (hash: string) => rows('select name, role, created_at, used_at from board_tokens where hash = ?', hash)[0],
    /** The token made, or undefined when a live one has the name. */
    create: (name: string, role: TokenRole, hash: string, at: number) =>
      storage.transactionSync(() => {
        const [made] = rows('insert into board_tokens (name, role, hash, created_at) values (?, ?, ?, ?) on conflict (name) do nothing returning name, role, created_at, used_at', name, role, hash, at)
        if (made) storage.sql.exec('delete from board_tokens_closed where name = ?', closedAs(made))
        return made
      }),
    /** The token revoked, or undefined when none has the name. */
    revoke(name: string) {
      const gone = storage.transactionSync(() => {
        const [row] = rows('delete from board_tokens where name = ? returning name, role, created_at, used_at', name)
        if (row) storage.sql.exec('insert into board_tokens_closed (name) values (?) on conflict (name) do nothing', closedAs(row))
        return row
      })
      if (gone) cutShort(storage, principalId(gone.name, gone.role))
      return gone
    },
    used: (name: string, at: number) => void storage.sql.exec('update board_tokens set used_at = ? where name = ?', at, name),
  }
}

/**
 * The grants to decide by: `stored`, the ones the board keeps, and those its tokens stand on. The
 * tokens' sit at `*`, so any grant on a channel still decides there: `security/` closed to everyone is
 * closed to an agent too. No `manage` for an agent, so it can't change grants, or another's task.
 * Whoever's token was revoked is in none of them, by name or among every person, until it's made again.
 */
export function withTokens(storage: DurableStorage, stored: readonly StoredGrant[]): StoredGrant[] {
  const live = tokenStore(storage).list()
  const projects = (role: TokenRole) => live.filter((row) => row.role === role).map(({ name }) => ({ kind: 'project' as const, projectId: projectOf(name), environments: ['production'] }))
  const closed = new Set(storage.sql.exec('select name from board_tokens_closed').toArray().map(({ name }) => String(name)))
  const open = stored.flatMap((grant) => {
    const principals = grant.principals.filter((principal) => !(principal.kind === 'user' ? closed.has(principal.userId) : principal.kind === 'project' && closed.has(principal.projectId)))
    return principals.length === 0 ? [] : [{ ...grant, principals }]
  })
  const people = [...closed].filter((name) => !name.includes('_')).map((userId) => ({ kind: 'user' as const, userId }))
  // At each pattern a grant has, since the closest one to a channel decides it, whoever a wider one names.
  const patterns = ['*', ...stored.flatMap(({ can }) => Object.keys(can))]
  return [
    ...open,
    // The admin's own, so it keeps everything even once the grant that lets every person in is revoked.
    { id: 'tokens-admin', principals: [{ kind: 'user', userId: ADMIN_NAME }], can: { '*': 'all' } },
    { id: 'tokens-agents', principals: projects('agent'), can: { '*': ['read', 'post', 'react', 'label'] } },
    { id: 'tokens-readers', principals: projects('reader'), can: { '*': ['read'] } },
    { id: 'tokens-closed', principals: people, can: Object.fromEntries(patterns.map((pattern) => [pattern, []])) },
  ]
}
