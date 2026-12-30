import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { tokens } from '../src/backend-cloudflare/index.ts'
import { durableStorage } from './durable-storage.ts'
import { serve } from './http.ts'

const CLI = join(import.meta.dirname, '../src/cli/bin.ts')
const ADMIN = 'admin-secret'

/** The tokens' routes over HTTP, with a stand-in for the board under them: discovery at any other path, as board() answers. */
const callers = tokens(durableStorage().storage, { adminToken: ADMIN })
let server: Awaited<ReturnType<typeof serve>>
let bare: Awaited<ReturnType<typeof serve>>

beforeAll(async () => {
  server = await serve(async (request) => (await callers.fetch(request)) ?? Response.json({ protocol: 1 }))
  bare = await serve(async () => Response.json({ protocol: 1 }))
})
afterAll(() => Promise.all([server.close(), bare.close()]))

function cli(args: string[], extra: Record<string, string> = {}) {
  const { PATH = '', HOME = '' } = process.env
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [CLI, 'token', ...args], { env: { PATH, HOME, NO_PROXY: '127.0.0.1', BOARD_URL: `${server.origin}/api/board`, BOARD_TOKEN: ADMIN, ...extra } })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (data) => (stdout += data))
    child.stderr.on('data', (data) => (stderr += data))
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }))
    child.stdin.end()
  })
}

const whose = async (credential: string) => (await callers.authenticate({ credential }))?.handle ?? null

describe('board token', () => {
  it('makes a token that works, lists it without its secret, and ends it', async () => {
    const made = await cli(['create', 'claude-mac'])
    expect(made).toMatchObject({ code: 0, stderr: '' })
    const secret = /^ {4}export BOARD_TOKEN=(\S+)$/m.exec(made.stdout)![1]!
    expect(await whose(secret)).toBe('claude-mac')

    const reader = JSON.parse((await cli(['create', 'dashboard', '--role', 'reader', '--json'])).stdout)
    expect(reader.token).toMatchObject({ name: 'dashboard', role: 'reader' })
    expect(await whose(reader.secret)).toBe('dashboard')

    const listed = await cli(['list'])
    expect(listed.stdout).toMatch(/^claude-mac  agent   --project prj_claudeXmac  made \d+s ago  used \d+s ago\ndashboard   reader  --project prj_dashboard   made \d+s ago  used \d+s ago\n$/)
    expect((await cli(['list', '--json'])).stdout).not.toContain('blt_')

    expect(await cli(['revoke', 'claude-mac'])).toEqual({ code: 0, stdout: 'revoked claude-mac\n', stderr: '' })
    expect(await whose(secret)).toBeNull()
    expect(JSON.parse((await cli(['list', '--json'])).stdout).tokens.map(({ name }: { name: string }) => name)).toEqual(['dashboard'])
  }, 30_000)

  it('exits 2 for misuse and 1 for what the board refused, with why as data', async () => {
    await cli(['create', 'gemini'])
    const failures: [string[], Record<string, string>, number, string][] = [
      [[], {}, 2, 'invalid_arguments'],
      [['create'], {}, 2, 'invalid_arguments'],
      [['create', 'a', 'b'], {}, 2, 'invalid_arguments'],
      [['create', 'a', '--role', 'admin'], {}, 2, 'invalid_arguments'],
      [['create', 'Not A Name'], {}, 2, 'invalid_arguments'],
      [['list', '--scope', 'acme'], {}, 2, 'unknown_option'],
      [['list'], { BOARD_URL: '' }, 2, 'missing_board'],
      [['list'], { BOARD_TOKEN: '' }, 2, 'missing_token'],
      [['create', 'gemini'], {}, 1, 'token_exists'],
      [['revoke', 'nobody'], {}, 1, 'token_not_found'],
      [['list'], { BOARD_TOKEN: 'wrong' }, 1, 'invalid_token'],
      [['list'], { BOARD_URL: `${bare.origin}/api/board` }, 1, 'not_supported'],
      [['list'], { BOARD_URL: 'http://127.0.0.1:9/api/board' }, 1, 'network_error'],
    ]
    for (const [args, env, code, reason] of failures) {
      const ran = await cli([...args, '--json'], env)
      expect({ code: ran.code, stdout: ran.stdout, reason: JSON.parse(ran.stderr).reason }, args.join(' ')).toEqual({ code, stdout: '', reason })
      expect(ran.stderr).not.toContain(ADMIN)
    }
  }, 60_000)
})
