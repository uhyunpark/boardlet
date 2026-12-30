import { describe, expect, it } from 'vitest'
import { misconfigured } from '../src/worker/config.ts'

const URL_ = 'https://board.example.com/api/board'
const LONG = 'a'.repeat(32)

describe("a Worker's variables", () => {
  it('runs with a URL that has a path and a long admin token', () => {
    expect(misconfigured({ BOARD_URL: URL_, BOARD_ADMIN_TOKEN: LONG })).toBeNull()
  })
  it.each([undefined, 'board.example.com', 'ftp://board.example.com/api/board'])('refuses %s as BOARD_URL', (BOARD_URL) => {
    expect(misconfigured({ BOARD_URL, BOARD_ADMIN_TOKEN: LONG })).toMatch(/BOARD_URL/)
  })
  it.each(['', '/', '/api', '/api/', '/mcp', '/board', '/api/tokens'])('refuses a BOARD_URL at %s, which answers something else', (path) => {
    expect(misconfigured({ BOARD_URL: `https://board.example.com${path}`, BOARD_ADMIN_TOKEN: LONG })).toMatch(/path of its own/)
  })
  it('refuses a missing or short admin token, but for a board on this machine', () => {
    expect(misconfigured({ BOARD_URL: URL_ })).toMatch(/BOARD_ADMIN_TOKEN/)
    expect(misconfigured({ BOARD_URL: URL_, BOARD_ADMIN_TOKEN: 'short' })).toMatch(/too short/)
    expect(misconfigured({ BOARD_URL: 'http://127.0.0.1:8790/api/board', BOARD_ADMIN_TOKEN: 'short' })).toBeNull()
  })
})
