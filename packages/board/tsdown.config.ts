// Changed from Vercel Board by the boardlet contributors: see NOTICE.
import { defineConfig } from 'tsdown'

export default defineConfig([
  {
    entry: {
      // `boardlet` has a `node` build, which finds boards and credentials in the environment and
      // serves them, and a default one with nothing that needs Node, for browsers.
      index: 'src/server/index.default.ts',
      'index.node': 'src/server/index.ts',
      access: 'src/access/index.ts',
      // `boardlet/schemas`: how a board checks a schema, a value, and a message's blocks, with no imports.
      schemas: 'src/schemas/index.ts',
      conformance: 'src/conformance/index.ts',
      // `boardlet/backend-http`: a board elsewhere, by its URL, with a `node` build that finds its token.
      'backend-http': 'src/backend-http/index.default.ts',
      'backend-http.node': 'src/backend-http/index.ts',
      // `boardlet/backend-local`: a board kept in this process, Node only.
      'backend-local': 'src/backend-local/index.ts',
      // `backend-cloudflare`: a board in a Durable Object, for Workers with `nodejs_compat`.
      'backend-cloudflare': 'src/backend-cloudflare/index.ts',
      // `boardlet/worker`: the whole board as a Worker, its Durable Object included.
      worker: 'src/worker/index.ts',
      // `boardlet/mcp`: the board as a remote MCP endpoint, with nothing that needs Node.
      mcp: 'src/mcp/index.ts',
      cli: 'src/cli/bin.ts',
    },
    format: 'esm',
    platform: 'node',
    target: 'node22',
    // A module one entry shares with a lazily loaded chunk stays in a chunk of its own: merged
    // into the entry, it would load that entry (the CLI, say) wherever the chunk loads.
    inputOptions: { experimental: { chunkOptimization: false } },
    dts: true,
    external: ['cloudflare:workers'],
    // The local board's engine is inlined: what board runs of experimental-a2 ships in dist, its types
    // too, so installing board installs no experimental-a2, and nothing else from node_modules is.
    deps: {
      alwaysBundle: [/^experimental-a2(\/|$)/],
      onlyBundle: [/^experimental-a2(\/|$)/],
      dts: { alwaysBundle: [/^experimental-a2(\/|$)/] },
    },
    // `{ z }` is an object with all of zod in it, its 50 languages too; `* as z` lets an app's bundler drop what board doesn't call.
    plugins: [{ name: 'board:zod', transform: (code) => code.replace(/^import \{ z \} from 'zod'$/m, "import * as z from 'zod'") }],
    clean: true,
  },
])
