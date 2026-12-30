/** The shortest admin token a board on the internet runs with: it's all that stands before everything on it. */
const ADMIN_TOKEN_MIN = 32
const LOCAL = ['localhost', '127.0.0.1', '[::1]']

/** What's wrong with a Worker's variables, in words for whoever deploys it, or null when they're fine. */
export function misconfigured({ BOARD_URL, BOARD_ADMIN_TOKEN }: { BOARD_URL?: string | undefined; BOARD_ADMIN_TOKEN?: string | undefined }): string | null {
  const url = BOARD_URL ? URL.parse(BOARD_URL) : null
  if (!url || !/^https?:$/.test(url.protocol)) return 'Set the BOARD_URL variable to where the board is, like https://board.example.com/api/board.'
  // At any of these, the API would answer for the page, the tokens, or MCP.
  if (/^\/(api|mcp|login|logout|board|api\/tokens)?\/*$/.test(url.pathname)) return 'BOARD_URL needs a path of its own for the API, like https://board.example.com/api/board.'
  if (!BOARD_ADMIN_TOKEN) return 'Set the BOARD_ADMIN_TOKEN secret: wrangler secret put BOARD_ADMIN_TOKEN.'
  if (BOARD_ADMIN_TOKEN.length < ADMIN_TOKEN_MIN && !LOCAL.includes(url.hostname)) return `BOARD_ADMIN_TOKEN is too short to guard a board on the internet: use at least ${ADMIN_TOKEN_MIN} characters, like openssl rand -hex 32 makes.`
  return null
}
