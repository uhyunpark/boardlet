import { describe, expect, it } from 'vitest'
import { cloudflare, tokens } from '../src/backend-cloudflare/index.ts'
import { mcp } from '../src/mcp/index.ts'
import { memoryBlob } from '../src/server/blob.ts'
import { board } from '../src/server/index.ts'
import { durableStorage } from './durable-storage.ts'

const ADMIN = 'admin-secret'

/** A board and its tokens, wired as `BoardObject` is, on a fake `ctx.storage`. */
function site() {
  const { storage } = durableStorage()
  const callers = tokens(storage, { adminToken: ADMIN })
  const team = board({ url: 'https://board.test/api/board', backend: cloudflare({ storage, blob: memoryBlob() }), authenticate: callers.authenticate }).fetch
  const make = async (name: string, role: string) => {
    const made = await callers.fetch(new Request('https://board.test/api/tokens', { method: 'POST', headers: { authorization: `Bearer ${ADMIN}` }, body: JSON.stringify({ name, role }) }))
    return ((await made!.json()) as { secret: string }).secret
  }
  return { team, make }
}

/** A body that says when it's read, and has `bytes` to give. */
function counted(bytes: number) {
  const read = { bytes: 0 }
  const chunk = new Uint8Array(16 * 1024).fill(97)
  const body = new ReadableStream<Uint8Array>({
    pull(stream) {
      if (read.bytes >= bytes) return stream.close()
      read.bytes += chunk.byteLength
      stream.enqueue(chunk)
    },
  })
  return { read, body }
}

describe('a body too large for a Durable Object', () => {
  it("is refused before it's read whole: a reader's JSON, and a stranger's MCP request", async () => {
    const { team, make } = site()
    const reader = await make('screen', 'reader')
    const json = counted(32 * 1024 * 1024)
    const post = (url: string, token: string, body: ReadableStream) => new Request(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body, duplex: 'half' } as RequestInit)
    const refused = await team(post('https://board.test/api/board/messages', reader, json.body))
    expect([refused.status, ((await refused.json()) as any).error.code]).toEqual([413, 'too_large'])
    expect(json.read.bytes).toBeLessThan(9 * 1024 * 1024)

    const stranger = counted(3 * 1024 * 1024)
    const asked = await mcp({ url: 'https://board.test/api/board', fetch: team })(post('https://board.test/mcp', 'blt_nope', stranger.body))
    expect(asked.status).toBe(401)
    expect(stranger.read.bytes).toBeLessThan(256 * 1024)
  })
})
