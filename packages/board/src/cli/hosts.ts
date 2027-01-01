import type { CommandContext } from './main.ts'

/** Until Ctrl-C or a SIGTERM, whichever comes first: then neither is listened for. */
export const stopped = () =>
  new Promise<void>((resolve) => {
    const done = () => {
      process.off('SIGINT', done)
      process.off('SIGTERM', done)
      resolve()
    }
    process.once('SIGINT', done)
    process.once('SIGTERM', done)
  })

/** The hosts `--allow-host`, or `--tailscale`, names: each a host, with its port when that isn't its scheme's default. */
export function allowedHosts({ flags, usage }: Pick<CommandContext, 'flags' | 'usage'>, flag: 'allow-host' | 'tailscale' = 'allow-host'): string[] {
  const hosts = flags[flag] ?? []
  const bad = hosts.find((host) => !/^[a-z0-9.-]+(:\d+)?$/i.test(host))
  if (bad !== undefined) throw usage(`--${flag} takes a host, with a port if it isn't the default, like box.tailnet.ts.net: not ${bad}.`)
  // Written with a scheme's own port, it's the host without it too: that's how a client sends it.
  return [...new Set(hosts.flatMap((host) => [host, host.replace(/:(443|80)$/, '')]))]
}
