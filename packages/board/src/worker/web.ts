// The board's page on a Worker: the inspector, signed in to with a token. The script itself,
// `dist/inspect/app.js`, is the Worker's static asset; this answers the page's HTML, the sign-in,
// and the proxy that turns the browser's cookie into the token the board checks.
import { attribute, CSP, relative, shell } from '../inspect/shell.ts'
import { readCapped } from '../server/routing.ts'

export type WebOptions = {
  /** The board's API base, `https://board.example.com/api/board`. */
  url: string
  /** The board's own handler. */
  fetch: (request: Request) => Promise<Response>
}

/** How long a browser stays signed in. Revoking its token signs it out sooner. */
const SIGNED_IN_S = 60 * 60 * 24 * 30
/** As much as signing in sends: anyone may try, so nothing longer is read. */
const LOGIN_MAX = 8192
/** The longest path signing in comes back to. */
const NEXT_MAX = 1024
/** What the page sends its proxy: no secret, but a header no other site's page can send without asking first. */
const PAGE = 'page'
// Not `no-referrer`: a browser posts a form from such a page with `Origin: null`, and signing in checks it.
const HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin' }
/** The page asks nothing of any other host: its files go through the board, unlike a board's whose storage signs URLs. */
const PAGE_CSP = CSP.replace("connect-src 'self' https:", "connect-src 'self'")
const LOGIN_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"

/**
 * Answers everything a browser asks of the board outside its API: `/login`, `/logout`, `/board/*`
 * for the page's reads and writes, and the page at every other path. The token stays in an
 * `HttpOnly` cookie, so no script holds it, and every request goes through the board's own checks.
 */
export function web({ url, fetch: ask }: WebOptions): (request: Request) => Promise<Response> {
  const api = url.replace(/\/+$/, '')

  /** Who the token is, or null when the board doesn't know it. */
  async function known(token: string): Promise<boolean> {
    const answer = await ask(new Request(`${api}/me`, { headers: { authorization: `Bearer ${token}` } }))
    await answer.body?.cancel()
    // Anything else that went wrong isn't the token's fault, and the page says it better.
    return answer.status !== 401
  }

  async function login(request: Request): Promise<Response> {
    if (!sameOrigin(request)) return text(403, 'sign in from the board’s own page')
    const form = await readCapped(request, LOGIN_MAX)
      .then((sent) => new Response(sent as Uint8Array<ArrayBuffer>, { headers: { 'content-type': request.headers.get('content-type') ?? '' } }).formData())
      .catch(() => null)
    const token = form?.get('token')
    const next = pathIn(request, form?.get('next'))
    // What a header can't carry is no token of ours, and building the request would throw.
    if (typeof token !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(token.trim()) || !(await known(token.trim()))) return loginPage(401, 'The board doesn’t know this token.', next)
    return new Response(null, { status: 303, headers: { ...HEADERS, location: next, 'set-cookie': cookie(request, encodeURIComponent(token.trim()), SIGNED_IN_S) } })
  }

  async function proxy(request: Request, path: string, search: string, token: string): Promise<Response> {
    const reading = request.method === 'GET' || request.method === 'HEAD'
    const site = request.headers.get('sec-fetch-site')
    if (request.headers.get('x-inspect-token') !== PAGE || (site !== null && site !== 'same-origin') || (!reading && !sameOrigin(request)))
      return error(403, 'forbidden', "the board is reachable here only from its own page: use its API with a token")
    if (relative(path)) return error(400, 'bad_path', 'no relative paths')
    const headers = new Headers({ authorization: `Bearer ${token}` })
    for (const name of ['content-type', 'content-length', 'accept', 'x-board-filename', 'x-board-profile']) {
      const value = request.headers.get(name)
      if (value !== null) headers.set(name, value)
    }
    const answer = await ask(new Request(`${api}${path === '/' ? '' : path}${search}`, { method: request.method, headers, body: reading ? null : request.body, duplex: 'half', signal: request.signal } as RequestInit))
    // Only the type: a file someone attached mustn't bring headers of its own to this origin.
    return new Response(answer.body, { status: answer.status, headers: { ...HEADERS, 'content-type': answer.headers.get('content-type') ?? 'application/json' } })
  }

  return async (request) => {
    const { protocol, host, pathname, search } = new URL(request.url)
    // A domain of one's own answers plain http too, where the token would cross the network in the clear.
    if (protocol === 'http:' && api.startsWith('https:'))
      return request.method === 'GET' || request.method === 'HEAD' ? new Response(null, { status: 308, headers: { ...HEADERS, location: `https://${host}${pathname}${search}` } }) : text(403, 'this board is on https')
    const token = tokenOf(request)
    if (pathname === '/login' && request.method === 'POST') return login(request)
    if (pathname === '/logout' && request.method === 'POST') {
      if (!sameOrigin(request)) return text(403, 'sign out from the board’s own page')
      return new Response(null, { status: 303, headers: { ...HEADERS, location: '/login', 'set-cookie': cookie(request, '', 0) } })
    }
    if (pathname === '/board' || pathname.startsWith('/board/'))
      return token === null ? error(401, 'unauthorized', 'signed out: reload the page to sign in') : proxy(request, pathname.slice('/board'.length) || '/', search, token)
    if (request.method !== 'GET' && request.method !== 'HEAD') return text(405, 'method not allowed')
    if (pathname === '/login') return loginPage(200, null, pathIn(request, new URLSearchParams(search).get('next')), token !== null)
    if (token === null || !(await known(token))) return new Response(null, { status: 303, headers: { ...HEADERS, location: loginFor(pathIn(request, pathname + search)) } })
    return html(200, shell({ token: PAGE, profile: null, base: '' }), PAGE_CSP)
  }
}

/** `__Host-` ties the cookie to this host over https. Local dev is http, where no browser takes that name. */
const cookieName = (request: Request) => (new URL(request.url).protocol === 'https:' ? '__Host-board' : 'board')

/**
 * `Lax`: a link someone follows from another site opens the board signed in. No other site's page
 * reads or writes with it, since the proxy takes only what the board's own page sends.
 */
const cookie = (request: Request, value: string, age: number) =>
  `${cookieName(request)}=${value}; Path=/; Max-Age=${age}; HttpOnly; SameSite=Lax${new URL(request.url).protocol === 'https:' ? '; Secure' : ''}`

function tokenOf(request: Request): string | null {
  const name = `${cookieName(request)}=`
  const found = (request.headers.get('cookie') ?? '').split(/; */).find((pair) => pair.startsWith(name))
  try {
    const token = found && decodeURIComponent(found.slice(name.length))
    return token && /^[\x21-\x7e]{1,512}$/.test(token) ? token : null
  } catch {
    return null
  }
}

/** `asked` as a path of this board's page, to open once signed in, or `/` for anything else: no other site's, and none of the paths that aren't the page. */
function pathIn(request: Request, asked: unknown): string {
  if (typeof asked !== 'string' || !asked.startsWith('/') || asked.length > NEXT_MAX) return '/'
  const { origin } = new URL(request.url)
  if (!URL.canParse(asked, origin)) return '/'
  const url = new URL(asked, origin)
  // Two slashes left at its start, once its dots are gone, would name a host.
  if (url.origin !== origin || url.pathname.startsWith('//') || /^\/(login|logout|board)(\/|$)/.test(url.pathname)) return '/'
  return url.pathname + url.search
}

const loginFor = (next: string) => (next === '/' ? '/login' : `/login?next=${encodeURIComponent(next)}`)

/** A write's `Origin` is this board's. */
const sameOrigin = (request: Request) => request.headers.get('origin') === new URL(request.url).origin

const html = (status: number, body: string, csp: string) => new Response(body, { status, headers: { ...HEADERS, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': csp } })
const text = (status: number, body: string) => new Response(body, { status, headers: { ...HEADERS, 'content-type': 'text/plain; charset=utf-8' } })
const error = (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status, headers: HEADERS })

const loginPage = (status: number, problem: string | null, next: string, signedIn = false) =>
  html(
    status,
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Sign in · board</title>
<style>
body { font: 15px/1.5 system-ui, sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center }
main { width: min(320px, calc(100vw - 40px)) }
h1 { font-size: 18px; font-weight: 600; margin: 0 0 16px }
label { display: block; margin-bottom: 6px }
input, button { font: inherit; width: 100%; box-sizing: border-box; padding: 9px 12px; border-radius: 8px; border: 1px solid color-mix(in srgb, currentColor 25%, transparent) }
input { background: transparent; color: inherit; font-size: 16px }
button { margin-top: 12px; background: CanvasText; color: Canvas; border-color: transparent }
form + form button { background: transparent; color: inherit; border-color: color-mix(in srgb, currentColor 25%, transparent) }
p { margin: 10px 0 0 }
</style>
</head>
<body>
<main>
<h1>Sign in to the board</h1>
<form method="post" action="/login">
${next === '/' ? '' : `<input type="hidden" name="next" value="${attribute(next)}">\n`}<label for="token">Your token</label>
<input id="token" name="token" type="password" autocomplete="current-password" required autofocus${problem ? ' aria-invalid="true" aria-describedby="problem"' : ''}>
${problem ? `<p id="problem" role="alert">${problem}</p>\n` : ''}<button>Sign in</button>
</form>
${signedIn ? '<form method="post" action="/logout"><button>Sign out</button></form>\n' : ''}</main>
</body>
</html>`,
    LOGIN_CSP,
  )
