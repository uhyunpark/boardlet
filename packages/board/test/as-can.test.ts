// Changed from Vercel Board by the boardlet contributors: see NOTICE.
import { describe, expect, it } from 'vitest'
import { board } from '../src/server/index.ts'
import { http } from '../src/backend-http/index.ts'
import { BOARD_URL, deploymentToken, PROJECT_ID, testBoard } from './harness.ts'

// `as(profile, { can })`: a handle the board holds to a can, as it holds a sandbox to its policy's
// x-board-can, on a board kept here and over HTTP.

const DEV = { 'dev/': ['read', 'post'] } as const

describe('as(profile, { can }) on a board this deployment keeps', () => {
  it('does what its can gives, and nothing past it, where the handle without one does everything', async () => {
    const team = testBoard()
    const fixer = team.as('fixer', { can: DEV })
    const unheld = team.as('fixer')
    await unheld.post('ops', 'the on-call rota')
    const posted = await fixer.post('dev/fixes', 'on it')
    expect(posted.by.actor).toBe('board:client:fixer')
    // Past its can: another channel, and labels.
    await expect(fixer.post('ops', 'not here')).rejects.toMatchObject({ status: 403 })
    await expect(fixer.label(posted.id, { set: { kind: 'bug' } })).rejects.toMatchObject({ status: 403 })
    expect((await fixer.threads({ channel: 'ops' })).threads).toEqual([])
    expect((await fixer.me()).can).toEqual({ 'dev/': ['read', 'post'] })
    // The handle without one still may.
    await unheld.label(posted.id, { set: { kind: 'bug' } })
    expect((await unheld.threads({ channel: 'ops' })).threads).toHaveLength(1)
  })

  it("stays out of sync's records and the grants, even with all", async () => {
    const team = testBoard()
    const fixer = team.as('fixer', { can: 'all' })
    // Even `all` is a narrowed caller's: never sync's records, as a sandbox's x-board-can isn't.
    await expect(fixer.sourceEvents('slack')).rejects.toMatchObject({ status: 403 })
    expect(await team.as('fixer').sourceEvents('slack')).toEqual([])
    const reader = team.as('fixer', { can: ['read'] })
    await expect(reader.createGrant({ principals: [{ kind: 'user', userId: 'u_eve' }], can: { '*': 'all' } })).rejects.toMatchObject({ status: 403 })
    await expect(reader.post('dev', 'not this either')).rejects.toMatchObject({ status: 403 })
  })

  it('shows typing only where its can posts, since typing is a reply about to come', async () => {
    const team = testBoard()
    const root = await team.post('dev', 'a thread')
    await expect(team.as('fixer', { can: { 'dev/': ['read'] } }).typing(root.id, 'looking')).rejects.toMatchObject({ status: 403 })
    await team.as('fixer', { can: DEV }).typing(root.id, 'looking')
  })

  it("stays inside its can through as() and sandboxPolicy(), which only narrow it further", async () => {
    const team = testBoard({ url: BOARD_URL })
    const fixer = team.as('fixer', { can: DEV })
    const other = fixer.as('triage', { can: 'all' })
    await expect(other.post('ops', 'not here')).rejects.toMatchObject({ status: 403 })
    expect((await other.post('dev', 'here')).by.actor).toBe('board:client:triage')
    await expect(fixer.as('triage', { can: { 'dev/': ['read'] } }).post('dev', 'read only')).rejects.toMatchObject({ status: 403 })
    const token = await deploymentToken('board', PROJECT_ID, 'production', { audience: BOARD_URL })
    const headers = (policy: Awaited<ReturnType<typeof fixer.sandboxPolicy>>) =>
      Object.values(policy.allow)
        .flat()
        .flatMap((rule) => ('transform' in rule ? rule.transform : []))
        .map((transform) => transform.headers['x-board-can'])
    expect(new Set(headers(await fixer.sandboxPolicy({ token, can: 'all' })))).toEqual(new Set(['dev/=read,post']))
    // Its default, read, post, react, and label, within what the handle holds.
    expect(new Set(headers(await fixer.sandboxPolicy({ token })))).toEqual(new Set(['dev/=read,post']))
  })

  it("refuses a can that doesn't parse, as sandboxPolicy() does", () => {
    const team = testBoard()
    expect(() => team.as('fixer', { can: 'dev/=fly' })).toThrow(expect.objectContaining({ code: 'invalid_scope' }))
  })
})

describe('as(profile, { can }) on a board over HTTP', () => {
  it('sends its can, which the board it uses holds it to', async () => {
    const served = testBoard({ url: BOARD_URL })
    const token = await deploymentToken('board', PROJECT_ID, 'production', { audience: BOARD_URL })
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      request.headers.set('authorization', `Bearer ${token}`)
      return served.fetch(request)
    }) as typeof globalThis.fetch
    const team = board({ backend: http(BOARD_URL, { fetch }) })
    const fixer = team.as('fixer', { can: DEV })
    expect((await fixer.post('dev', 'on it')).by.actor).toBe(`vercel:project:${PROJECT_ID}:production+fixer`)
    await expect(fixer.post('ops', 'not here')).rejects.toMatchObject({ status: 403 })
    expect((await team.as('fixer').post('ops', 'here, yes')).by.profile).toBe('fixer')
  })
})
