// Changed from Vercel Board by the boardlet contributors: see NOTICE.
// The standalone `board` CLI's own commands, which run something on this machine: `serve`, a
// `local()` board, and `token`. An app that embeds board's CLI leaves them out, so it never loads a
// local board.
import { appendFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { projectDir } from '../client/node.ts'
import { option } from './commands.ts'
import { allowedHosts, stopped } from './hosts.ts'
import type { Command, CommandContext } from './main.ts'
import { token } from './token.ts'

/** Keeps the local board's log (`.board/`) out of the project's Git. */
async function ignoreLog(root: string) {
  const path = join(root, '.gitignore')
  const ignore = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return ''
    throw error
  })
  if (!ignore.split(/\r?\n/).some((line) => /^\/?\.board\/?$/.test(line)))
    await appendFile(path, `${ignore && !ignore.endsWith('\n') ? '\n' : ''}.board/\n`)
}

const serve: Command = {
  spec: {
    name: 'serve',
    description:
      "run a board on this machine (127.0.0.1:4100) until Ctrl-C: other commands reach it with --url or BOARD_URL. Its log lives in .board/, and you're local:user:<your OS user>",
    arguments: [],
    options: [
      option('port', 'the port to listen on (default: 4100)'),
      option('dir'),
      option('allow-host', 'also answer requests for this host, from a proxy in front: the board is at its URL there'),
      option('tailscale'),
    ],
    examples: [
      { name: 'run a board here', value: 'serve' },
      { name: 'share it on your tailnet, behind tailscale serve', value: 'serve --tailscale box.tailnet.ts.net' },
      { name: 'serve it behind another proxy, on another name', value: 'serve --allow-host box.example.com' },
    ],
  },
  async run(args, { flags, out, usage, portFlag }: CommandContext) {
    if (args.length > 0) throw usage('serve takes no arguments: pass its port with --port, and its directory with --dir.')
    const port = portFlag()
    const hosts = allowedHosts({ flags, usage })
    const tailscale = allowedHosts({ flags, usage }, 'tailscale')
    // Another proxy to the same port could carry a caller's own Tailscale-User-Login, at Tailscale's host.
    if (tailscale.length > 0 && hosts.length > 0)
      throw usage("--tailscale takes Tailscale's word for who's calling, which another proxy in front could forge: it doesn't go with --allow-host.")
    const root = projectDir()
    const { serveLocal } = await import('./serve.ts')
    const local = await serveLocal({
      dir: flags.dir ?? join(root, '.board'),
      hosts,
      tailscale,
      ...(port !== undefined ? { port } : {}),
    })
    try {
      if (!flags.dir) await ignoreLog(root)
      out(`serving a local board at ${local.url} as ${local.principal}, its log in ${local.dir}  (Ctrl-C to stop)`)
      out(`reach it with --url ${local.url}, or BOARD_URL=${local.url}`)
      // What to hand the people on it, and the one command that puts Tailscale in front.
      for (const host of new Set(tailscale.map((named) => new URL(`https://${named}`).host)))
        out(`on your tailnet, behind tailscale serve --bg ${local.port}: BOARD_URL=https://${host}/api/board`)
      await stopped()
    } finally {
      await local.close()
    }
    return 0
  },
}

/** The commands only the standalone `board` has, in the order its help lists them. */
export const local: Record<string, Command> = { serve, token }
