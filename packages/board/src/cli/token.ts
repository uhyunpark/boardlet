// `token`: who may use a board that keeps its callers' tokens (`tokens()` in
// `boardlet/backend-cloudflare`). Its routes are beside the board, not in its protocol, so this asks
// them itself, at `/api/tokens` on the board's origin.
import { TOKEN_ROLES, type TokenRole } from '../tokens/store.ts'
import type { TokenView } from '../tokens/index.ts'
import type { Recovery } from './failure.ts'
import { ago } from './format.ts'
import { Failed, type Command, type CommandContext } from './main.ts'

const HELP: Recovery = { instruction: 'See how to use it', argv: ['vb', 'token', '--help'] }
const LIST: Recovery = { instruction: 'See the tokens', argv: ['vb', 'token', 'list'] }

/** Where the board's tokens are managed, and the credential to send. */
function target({ flags, usage }: CommandContext): { url: string; credential: string } {
  const board = (flags.url ?? process.env.BOARD_URL)?.trim()
  if (!board) throw new Failed({ class: 'missing_input', reason: 'missing_board', message: 'No board to manage the tokens of.', next: [{ instruction: "Set BOARD_URL to the board's URL, or pass --url" }], actionRequired: true })
  if (!/^https?:\/\//i.test(board) || !URL.canParse(board)) throw usage(`A board's URL starts with https://, and ${board} doesn't look like one.`)
  const credential = process.env.BOARD_TOKEN?.trim()
  if (!credential) throw new Failed({ class: 'missing_input', reason: 'missing_token', message: 'Managing tokens takes the admin token.', next: [{ instruction: "Set BOARD_TOKEN to the Worker's BOARD_ADMIN_TOKEN" }], actionRequired: true })
  return { url: new URL('/api/tokens', board).href, credential }
}

/** Asks for `what`, or fails saying it couldn't: `create token gemini`. */
async function ask<T>(context: CommandContext, what: string, method: string, path: string, body: object | null, holds: keyof T & string): Promise<T> {
  const { url, credential } = target(context)
  const fail = (failure: Omit<ConstructorParameters<typeof Failed>[0], 'data'>, data: Record<string, unknown> = {}) => new Failed({ ...failure, data: { board: url, ...data } })
  let response: Response
  let text: string
  try {
    response = await fetch(`${url}${path}`, {
      method,
      headers: { authorization: `Bearer ${credential}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      // The admin token goes to this board and nowhere it points.
      redirect: 'manual',
    })
    text = await response.text()
  } catch {
    throw fail({ class: 'network', reason: 'network_error', message: "Couldn't reach the board.", context: [['Board', url]], next: [{ instruction: 'Check its URL, and that this machine can reach it, then run it again' }] })
  }
  let answer: unknown
  try {
    answer = JSON.parse(text)
  } catch {
    answer = null
  }
  const { status } = response
  if (response.ok && typeof answer === 'object' && answer !== null && Object.hasOwn(answer, holds)) return answer as T
  const said = (answer as { error?: { code?: unknown; message?: unknown } } | null)?.error
  const code = typeof said?.code === 'string' ? said.code : null
  const message = typeof said?.message === 'string' ? said.message : null
  const theirs = { ...(message ? { details: [message] } : {}), context: [['Board', url]] as [string, string][] }
  const data = code ? { error: { code, message } } : {}
  if (status === 401) throw fail({ class: 'auth', reason: 'invalid_token', message: "The board didn't accept your credentials.", ...theirs, next: [{ instruction: "Set BOARD_TOKEN to the Worker's BOARD_ADMIN_TOKEN" }] }, data)
  if (status === 403) throw fail({ class: 'permission', reason: 'permission_denied', message: `You can't ${what}.`, ...theirs, next: [{ instruction: "Set BOARD_TOKEN to the Worker's BOARD_ADMIN_TOKEN" }] }, data)
  if (code === 'token_not_found') throw fail({ class: 'not_found', reason: code, message: `Can't ${what}. No token has that name.`, next: [LIST] }, data)
  if (code === 'token_exists') {
    const name = what.split(' ').at(-1)!
    throw fail({ class: 'conflict', reason: code, message: `Can't ${what}. There's one by that name.`, next: [{ instruction: 'To give it a new secret, revoke it, then create it again', argv: ['vb', 'token', 'revoke', name] }] }, data)
  }
  if (status === 400) throw fail({ class: 'usage', reason: 'invalid_arguments', message: `Can't ${what}.`, ...(message ? { details: [message] } : {}), next: [HELP] }, data)
  if (code === 'no_admin_token') throw fail({ class: 'platform', reason: code, message: `Can't ${what}. The board has no admin token.`, context: theirs.context, next: [{ instruction: 'Set one on the Worker', argv: ['wrangler', 'secret', 'put', 'BOARD_ADMIN_TOKEN'] }] }, data)
  // A board without them answers its discovery, or that there's nothing there.
  if (response.ok || status === 404 || status === 405) throw fail({ class: 'platform', reason: 'not_supported', message: `Can't ${what}. This board keeps no tokens.`, context: theirs.context }, data)
  throw fail({ class: 'platform', reason: 'api_error', message: `Failed to ${what}. The board answered ${status}.`, ...theirs }, data)
}

const used = (token: TokenView) => (token.lastUsedAt === null ? 'never used' : `used ${ago(token.lastUsedAt)} ago`)

/** Who it is, as a grant takes it: `--project prj_laptop`, or `--user ada`. */
const asGranted = ({ principal }: TokenView) => {
  const [, kind, id] = principal.split(':')
  return `--${kind} ${id}`
}

/** Rows with their columns lined up. */
function columns(rows: readonly string[][]): string {
  const widths = rows[0]?.map((_, at) => Math.max(...rows.map((row) => row[at]!.length))) ?? []
  return rows.map((row) => row.map((cell, at) => (at === row.length - 1 ? cell : cell.padEnd(widths[at]!))).join('  ')).join('\n')
}

const name = { name: 'name', required: true, description: 'lowercase letters, digits, and hyphens, up to 40: claude-mac' } as const

export const token: Command = {
  spec: {
    name: 'token',
    description: 'who may use a board of your own: a token for each machine and person, managed with the admin token in BOARD_TOKEN',
    arguments: [],
    options: [],
    examples: [],
    subcommands: [
      {
        name: 'create',
        description: 'make a token, and print its secret once; a revoked name made again is who it was',
        arguments: [name],
        options: [{ name: 'role', type: 'string', value: 'role', description: 'agent: read, post, and work tasks. reader: read. owner: a person, everything (default: agent)' }],
        examples: [
          { name: "make an agent's token", value: 'token create claude-mac' },
          { name: 'make one that only reads', value: 'token create dashboard --role reader' },
        ],
      },
      {
        name: 'list',
        description: 'the tokens: name, role, who each is in a grant, and when it was made and last used',
        arguments: [],
        options: [],
        examples: [{ name: 'see who has a token', value: 'token list' }],
      },
      {
        name: 'revoke',
        description: 'end a token now: its next request is refused',
        arguments: [name],
        options: [],
        examples: [{ name: "end an agent's token", value: 'token revoke claude-mac' }],
      },
    ],
  },
  async run([verb, named, ...extra], context) {
    const { flags, out, usage } = context
    const role = (flags as { role?: string }).role
    const result = (value: object) => out(JSON.stringify(value, null, process.stdout.isTTY ? 2 : undefined))
    if (verb !== 'create' && verb !== 'list' && verb !== 'revoke') throw usage(verb === undefined ? 'token takes create, list, or revoke.' : `Unknown command ${verb} for vb token.`)
    if (role !== undefined && verb !== 'create') throw usage(`--role goes with token create, not ${verb}.`)

    if (verb === 'list') {
      if (named !== undefined) throw usage('token list takes no arguments.')
      const { tokens } = await ask<{ tokens: TokenView[] }>(context, 'list tokens', 'GET', '', null, 'tokens')
      if (flags.json) result({ tokens })
      else out(tokens.length === 0 ? 'no tokens' : columns(tokens.map((one) => [one.name, one.role, asGranted(one), `made ${ago(one.createdAt)} ago`, used(one)])))
      return 0
    }

    if (named === undefined) throw usage(`Missing the token's name, like claude-mac.`)
    if (extra.length > 0) throw usage(`token ${verb} takes one name.`)
    if (verb === 'revoke') {
      const { token: gone } = await ask<{ token: TokenView }>(context, `revoke token ${named}`, 'DELETE', `/${encodeURIComponent(named)}`, null, 'token')
      if (flags.json) result({ token: gone })
      else out(`revoked ${gone.name}`)
      return 0
    }
    if (role !== undefined && !TOKEN_ROLES.includes(role as TokenRole)) throw usage(`--role takes ${TOKEN_ROLES.join(', ')}, and ${role} isn't one.`)
    const made = await ask<{ token: TokenView; secret: string }>(context, `create token ${named}`, 'POST', '', { name: named, ...(role ? { role } : {}) }, 'secret')
    if (flags.json) result({ token: made.token, secret: made.secret })
    else out(`created ${made.token.name}  ${made.token.role}\n\n    # its BOARD_TOKEN, shown only now\n    export BOARD_TOKEN=${made.secret}`)
    return 0
  },
}
