// Changed from Vercel Board by the boardlet contributors: see NOTICE.
// `boardlet` outside Node (a browser, a Worker): board() with nothing that needs Node. It reads no
// environment and verifies no tokens by itself, so pass a backend (and to serve requests,
// `authenticate`); everything else runs as it does in Node.
import { createBoard, type Board, type BoardOptions } from './board.ts'

/**
 * The handle on a board, on the `backend` you pass: outside Node nothing reads `BOARD_URL` and
 * `BOARD_TOKEN` from the environment, so `http(url, { fetch })` from `boardlet/backend-http` takes
 * them, or in a page, sends the page's own session.
 */
export function board(options: BoardOptions = {}): Board {
  return createBoard(options, {
    backend: () => {
      throw new Error("board: there's no board to use: pass a backend, board({ backend }). BOARD_URL and BOARD_TOKEN are read only in Node; elsewhere pass http(url, { fetch }) from boardlet/backend-http")
    },
    serving: null,
  })
}

export * from './exports.ts'
