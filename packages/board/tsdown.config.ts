// Changed from Vercel Board by the boardlet contributors: see NOTICE.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { build, defineConfig, type InlineConfig, type Rolldown } from 'tsdown'

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url))

// `inspect`'s page: one prebuilt file, React included, so installing the
// package installs no UI dependencies.
export const page = {
  config: false,
  cwd: here('.'),
  entry: { app: 'src/inspect/main.tsx' },
  // Its source is `inspector/`, an app's own code: it imports board by its name, which the tsconfig's
  // `paths` say is this source.
  tsconfig: here('tsconfig.json'),
  outDir: 'dist/inspect',
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  dts: false,
  clean: true,
  hash: false,
  fixedExtension: false,
  outExtensions: () => ({ js: '.js' }),
  deps: { alwaysBundle: [/.*/], onlyBundle: false },
  // The page's stylesheet goes in its one file too: its entry puts it in the document.
  define: { 'process.env.NODE_ENV': '"production"', INSPECTOR_STYLE: JSON.stringify(readFileSync(here('inspector/style.css'), 'utf8')) },
  logLevel: 'warn',
} satisfies InlineConfig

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
      // `boardlet/inspect`: the inspector as a route handler in your app, with its page beside it.
      inspect: 'src/inspect/handler.ts',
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
    plugins: [inspectorPage()],
    clean: true,
  },
])

/**
 * `inspect`'s page is built with the rest, into `dist/inspect/app.js`, which the standalone CLI
 * reads where board is installed, and running from source too.
 */
function inspectorPage(): Rolldown.Plugin {
  return {
    name: 'board:inspector-page',
    async buildStart() {
      await build(page)
    },
  }
}
