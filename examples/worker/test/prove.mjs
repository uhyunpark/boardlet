// Proves, in workerd, what the unit tests fake: a board's timers go off with no request to wake it,
// after a crash and after an eviction, and its statements stay within a Durable Object's limits.
// `node test/prove.mjs [port]`, once the package is built. It takes about two minutes.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const port = Number(process.argv[2] ?? 8792)
const api = `http://127.0.0.1:${port}/api/board`
const token = randomUUID()
const state = mkdtempSync(join(tmpdir(), 'board-proof-'))
const here = (path) => fileURLToPath(new URL(path, import.meta.url))
const failures = []

function check(what, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail === undefined ? '' : `: ${detail}`}`)
  if (!ok) failures.push(what)
}

/** `wrangler dev` on the same state each time, in a process group of its own. */
async function start() {
  const child = spawn(
    here('../node_modules/.bin/wrangler'),
    ['dev', '--config', here('wrangler.jsonc'), '--port', String(port), '--persist-to', state, '--var', `BOARD_URL:${api}`, '--var', `BOARD_TOKEN:${token}`],
    { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false', NO_PROXY: '127.0.0.1,localhost' } },
  )
  const lines = []
  const read = (chunk) => {
    for (const line of String(chunk).split('\n')) if (/\[proof\]|\[board\]|Ready|rror/.test(line)) lines.push({ at: Date.now(), line: line.trim() })
  }
  child.stdout.on('data', read)
  child.stderr.on('data', read)
  const exited = new Promise((resolve) => child.once('exit', resolve))
  const kill = async () => {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {}
    await exited
  }
  for (let i = 0; !lines.some(({ line }) => line.includes('Ready')); i++) {
    if (i > 300) {
      await kill()
      throw new Error('wrangler dev did not start')
    }
    await sleep(200)
  }
  return { lines, kill }
}

async function call(method, path, body) {
  const response = await fetch(`${api}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: response.status, body: await response.json() }
}
async function ok(method, path, body) {
  const answer = await call(method, path, body)
  if (answer.status >= 300) throw new Error(`${method} ${path}: ${answer.status} ${JSON.stringify(answer.body)}`)
  return answer.body
}
const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`
const show = (lines, since) => lines.forEach(({ at, line }) => console.log(`     +${seconds(at - since)} ${line}`))
const requests = (lines) => lines.filter(({ line }) => line.includes('a request')).length

/** A schedule's message, and how long after its time it was posted. */
async function sent(text, due) {
  const { messages } = await ok('GET', '/messages?channel=proof&limit=500')
  const message = messages.find((one) => one.text === text)
  return message ? Date.parse(message.createdAt) - due : null
}

let server
try {
  server = await start()

  console.log('\nlimits')
  const root = (await ok('POST', '/messages', { channel: 'proof', text: 'a long thread' })).message
  for (let i = 0; i < 150; i++) await ok('POST', '/messages', { re: root.id, text: `reply ${i}`, labels: { n: String(i) } })
  check('reads a thread of 151 messages', (await ok('GET', `/messages/${root.id}`)).replies.length === 150)
  check('lists 151 messages', (await ok('GET', '/messages?channel=proof&limit=500')).messages.length === 151)
  check('reads the events of 100 of them', (await ok('GET', '/events?channel=proof&last=100')).events.length === 100)
  const text = `100% of a_b ${'long text '.repeat(18)}`.trim()
  await ok('POST', '/messages', { channel: 'proof', text: `before ${text} after` })
  check(`searches for ${text.length} characters`, (await ok('GET', `/threads?channel=proof&text=${encodeURIComponent(text)}`)).threads.length === 1)
  const labels = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`k${i}`, `v${i}`]))
  const labeled = await call('POST', '/messages', { channel: 'proof', text: 'labels', labels })
  check('takes 120 labels, or says how many it does', labeled.status === 201 || labeled.status === 200 || labeled.status === 400, labeled.status)
  const batch = await call('POST', '/tasks/batch', { channel: 'proof/tasks', id: randomUUID(), tasks: Array.from({ length: 100 }, (_, i) => ({ text: `task ${i}`, labels: { a: '1', b: '2' } })) })
  check('makes 100 tasks at once', batch.status < 300, batch.status)
  const long = await call('POST', '/tasks/batch', { channel: 'proof/long', id: randomUUID(), tasks: Array.from({ length: 100 }, () => ({ text: '한'.repeat(10_000) })) })
  check('makes 100 of the longest tasks together, 3 MB', long.status === 201, long.status === 201 ? undefined : JSON.stringify(long.body))
  check('lists them', (await ok('GET', '/tasks?channel=proof/tasks&limit=500')).tasks.length === 100)
  const event = (raw) => ({ events: [{ id: randomUUID(), event: { kind: 'message', channel: 'github:acme/web', thread: 'github:acme/web:1', message: '1', subthread: null, isRoot: true, text: 'hi', context: null, author: { id: 'github:user:1', handle: 'one', name: 'One', avatar: null, isBot: false } }, raw }] })
  const push = async (raw) => call('POST', `/inbox/github`, event(raw))
  const [small, big] = [await push('x'), await push('x'.repeat(2_500_000))]
  check('refuses an event too big to keep as the request\'s fault', small.status < 300 && big.status === 400, `${small.status}, then ${big.status} ${big.body.error?.message ?? ''}`)

  console.log('\nfiles')
  const bytes = crypto.getRandomValues(new Uint8Array(60_000))
  const file = Buffer.concat(Array.from({ length: 50 }, () => bytes))
  const headers = { authorization: `Bearer ${token}` }
  const { attachment } = await (await fetch(`${api}/attachments`, { method: 'POST', headers: { ...headers, 'content-type': 'video/mp4', 'x-board-filename': 'three.mp4' }, body: file })).json()
  const whole = await fetch(`${api}/attachments/${attachment.id}`, { headers })
  check('gives a 3 MB file back as it was, with its type', file.equals(Buffer.from(await whole.arrayBuffer())) && whole.headers.get('content-type') === 'video/mp4', whole.headers.get('content-type'))
  const part = await fetch(`${api}/attachments/${attachment.id}`, { headers: { ...headers, range: 'bytes=1000000-1000099' } })
  check('and a part of it', part.status === 206 && file.subarray(1_000_000, 1_000_100).equals(Buffer.from(await part.arrayBuffer())), part.status)
  const none = await fetch(`${api}/attachments/AAAAAAAAAAAAAAAAAAAAAA`, { headers })
  check('answers 404 for one that is not there', none.status === 404, none.status)

  console.log('\na crash: a scheduled message, a lease, and a watcher that fails, with no request after')
  const began = Date.now()
  const answers = new Date(began + 20_000).toISOString()
  const stubborn = (await ok('POST', '/messages', { channel: 'proof', text: answers, labels: { stubborn: 'yes' } })).message
  const due = began + 25_000
  await ok('POST', '/schedules', { channel: 'proof', text: 'sent after the crash', at: new Date(due).toISOString() })
  const leased = Date.now()
  const { task } = await ok('POST', '/tasks', { channel: 'proof', text: 'a task left behind', claim: true, lease: 30 })
  await sleep(4_000)
  show(server.lines.filter(({ at, line }) => at >= began && !line.includes('a request')), began)
  await server.kill()
  console.log(`     +${seconds(Date.now() - began)} killed`)
  server = await start()
  await sleep(began + 50_000 - Date.now())
  show(server.lines, began)
  check('no request reached the board after the restart', requests(server.lines) === 0)
  const late = await sent('sent after the crash', due)
  check('the scheduled message went out on time', late !== null && Math.abs(late) < 3_000, late === null ? 'never' : `${late} ms late`)
  const { events } = await ok('GET', '/events?channel=proof&last=100')
  const expired = events.find((event) => event.type === 'task.expired')
  const over = expired && Date.parse(expired.createdAt) - leased - 30_000
  check('the lease ran out on time', over !== undefined && over > -1_000 && over < 3_000, over === undefined ? 'never' : `${over} ms late`)
  const { replies } = await ok('GET', `/messages/${stubborn.id}`)
  const waited = replies[0] && Date.parse(replies[0].createdAt) - Date.parse(answers)
  // The engine tries again when its next drain comes by, 6 to 10 seconds apart, and gives up after 5 tries.
  check('the watcher tried again, and answered once', replies.length === 1 && waited >= 0 && waited < 25_000, replies.length === 1 ? `${waited} ms after it could` : `${replies.length} answers`)
  void task

  console.log('\nan eviction: the object leaves memory, and its alarm brings it back')
  const quiet = Date.now()
  const next = quiet + 40_000
  await ok('POST', '/schedules', { channel: 'proof', text: 'sent after the eviction', at: new Date(next).toISOString() })
  const asked = Date.now()
  await sleep(next + 5_000 - Date.now())
  const since = server.lines.filter(({ at }) => at > asked)
  show(since, quiet)
  check('no request reached the board meanwhile', requests(since) === 0)
  check('the object had been evicted, and started again', since.some(({ line }) => line.includes('the object starts')))
  const after = await sent('sent after the eviction', next)
  check('the scheduled message went out on time', after !== null && Math.abs(after) < 3_000, after === null ? 'never' : `${after} ms late`)
} finally {
  await server?.kill()
  rmSync(state, { recursive: true, force: true })
}
console.log(failures.length === 0 ? '\nproved' : `\n${failures.length} failed`)
process.exitCode = failures.length === 0 ? 0 : 1
