// Changed from Vercel Board by the boardlet contributors: see NOTICE.
import { describe, expect, it } from 'vitest'
import type { Can } from '../src/access/index.ts'
import { caller, deploymentToken, personToken, testBoard } from './harness.ts'

type Kept = { id: string; text: string; by: { actor: string } }
type Known = { id: string; handle: string; name: string; kind: string; platform?: string }

const read = async (call: ReturnType<typeof caller>, channel: string) => (await call('GET', `/messages?channel=${channel}`)).body.messages as Kept[]
const actors = async (call: ReturnType<typeof caller>) => (await call('GET', '/actors')).body.actors as Known[]
const julianOn = async (fetch: (request: Request) => Promise<Response>) => caller(fetch, await personToken('julian'), {})

const ADA = { id: 'slack:user:U_ADA', handle: 'ada', name: 'Ada', avatar: null, isBot: false }
const GRACE = { id: 'slack:user:U_GRACE', handle: 'grace', name: 'Grace Hopper', avatar: null, isBot: false }

describe('a mention that comes in through a sync elsewhere', () => {
  /** The support project, which runs its own Slack sync and imports through the team's board. */
  const SUPPORT = 'vercel:project:prj_support:production'
  async function team() {
    const board = testBoard()
    const can = { '*': 'all' } as unknown as Can
    for (const one of await board.grants()) if (one.id === 'g2') await board.revokeGrant('g2')
    await board.createGrant({ principals: [{ kind: 'project', project: 'prj_support', environments: ['production'] }], can: can as never })
    const support = caller(board.fetch, await deploymentToken('support', 'prj_support', 'production'))
    expect((await support('POST', '/watchers', { watch: {}, sync: [{ key: 'slack', platform: 'slack' }] })).status).toBe(200)
    return { support, julian: await julianOn(board.fetch) }
  }
  const imported = (text: string, mentioned: (typeof GRACE)[]) => ({ op: 'post', author: ADA, from: 'slack', channel: 'firehose', text, mentioned })

  it('names them as the project names its users: the same actor they are once they write', async () => {
    const { support, julian } = await team()
    expect((await support('POST', '/sync/imports', imported('cc @[slack:user:U_GRACE]', [GRACE]))).status).toBe(200)
    expect((await read(julian, 'firehose')).map((kept) => [kept.text, kept.by.actor])).toEqual([[`cc @[${SUPPORT}+slack:user:U_GRACE]`, `${SUPPORT}+slack:user:U_ADA`]])
    const known = Object.fromEntries((await actors(julian)).map((actor) => [actor.id, [actor.handle, actor.name]]))
    expect(known[`${SUPPORT}+slack:user:U_ADA`]).toEqual(['support/ada', 'Ada'])
    expect(known[`${SUPPORT}+slack:user:U_GRACE`]).toEqual(['support/grace', 'Grace Hopper'])
    // He writes: the message is by the actor the mention named.
    expect((await support('POST', '/sync/imports', { op: 'post', author: GRACE, from: 'slack', channel: 'firehose', text: 'here' })).status).toBe(200)
    expect((await read(julian, 'firehose')).at(-1)?.by.actor).toBe(`${SUPPORT}+slack:user:U_GRACE`)
  })

  it("introduces no one its text doesn't mention, and says who an edit now does", async () => {
    const { support, julian } = await team()
    const ids = async () => (await actors(julian)).map((actor) => actor.id)
    const made = await support('POST', '/sync/imports', { ...imported('nobody here', [GRACE]), origin: { thread: 'slack:C1:500', subthread: null, message: '500', context: null } })
    expect(made.status).toBe(200)
    expect(await ids()).not.toContain(`${SUPPORT}+slack:user:U_GRACE`)
    const edited = await support('POST', '/sync/imports', { op: 'edit', author: ADA, from: 'slack', origin: { thread: 'slack:C1:500', message: '500' }, text: 'cc @[slack:user:U_GRACE]', mentioned: [GRACE] })
    expect(edited.status).toBe(200)
    expect((await read(julian, 'firehose')).map((kept) => kept.text)).toEqual([`cc @[${SUPPORT}+slack:user:U_GRACE]`])
    expect(await ids()).toContain(`${SUPPORT}+slack:user:U_GRACE`)
  })

  it("keeps the board's record of someone it knows: a mention only introduces", async () => {
    const { support, julian } = await team()
    // Grace writes first, as his own message names him; then a mention of him says otherwise.
    expect((await support('POST', '/sync/imports', { op: 'post', author: GRACE, from: 'slack', channel: 'firehose', text: 'here' })).status).toBe(200)
    expect((await support('POST', '/sync/imports', imported('cc @[slack:user:U_GRACE]', [{ ...GRACE, handle: 'someone', name: 'Someone Else' }]))).status).toBe(200)
    expect((await actors(julian)).find((actor) => actor.id === `${SUPPORT}+slack:user:U_GRACE`)).toMatchObject({ handle: 'support/grace', name: 'Grace Hopper' })
  })

  it('keeps a mention as it came where the name the board gives it would outgrow a message, and still meets them', async () => {
    const { support, julian } = await team()
    // 10,000 characters as it came: the project's name in the ID would make it longer.
    const text = `${'x'.repeat(9_976)} @[slack:user:U_GRACE]`
    expect((await support('POST', '/sync/imports', imported(text, [GRACE]))).status).toBe(200)
    expect((await read(julian, 'firehose')).map((kept) => kept.text === text)).toEqual([true])
    expect((await actors(julian)).map((actor) => actor.id)).toContain(`${SUPPORT}+slack:user:U_GRACE`)
  })

  it("refuses to introduce anyone who isn't a user of the key it came through", async () => {
    const { support, julian } = await team()
    const foreign = { ...GRACE, id: 'vercel:user:julian' }
    const refused = await support('POST', '/sync/imports', imported('cc @[vercel:user:julian]', [foreign]))
    expect([refused.status, await read(julian, 'firehose')]).toEqual([403, []])
  })
})
