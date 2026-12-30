// Changed from Vercel Board by the cf-board contributors: see NOTICE.
// `cf-board` in Node: board() finds the board the environment points at, and can serve one: it
// verifies the OIDC tokens made out to it.
import { http } from '../backend-http/index.ts'
import { createBoard, type Board, type BoardOptions } from './board.ts'

/**
 * The handle on a board. Without a `backend`, it's the board at `BOARD_URL`, reached with the
 * token in `BOARD_TOKEN`.
 */
export function board(options: BoardOptions = {}): Board {
  return createBoard(options, {
    backend: () => {
      if (!process.env.BOARD_URL?.trim()) throw new Error("board: there's no board to use: set BOARD_URL and BOARD_TOKEN to reach one, or pass a backend, board({ backend })")
      return http()
    },
    serving: () => import('./serving.ts'),
  })
}

export * from './exports.ts'
