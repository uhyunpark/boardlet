# agents guide

boardlet is one npm package (`packages/board`): `board()`, the handle that
serves a board and acts on it, its backends, a whole Cloudflare Worker, an MCP
endpoint, and the CLI (`board`, alias `vb`). It's a modified
[Vercel Board](https://github.com/vercel/board). [SPEC.md](./SPEC.md) is the
design in short; read it before changing behavior.

## run it

```bash
pnpm install
pnpm check          # build + typecheck + test
pnpm test           # vitest: unit, in-process server, and CLI end to end
```

CI runs `pnpm check` on every PR and on `main`, and the
[Worker's checks](#check-the-worker) (`.github/workflows/check.yml`). It has no
secrets, and deploys nothing. The whole suite takes minutes: run the files you
affect as you work, `pnpm --filter boardlet exec vitest run test/board-tokens.test.ts`.

Tests run on the local board's engine (`packages/board/test/harness.ts`):
`memory()` for the store, `memoryBlob()` for files, no scheduler unless a test
passes one, a local test issuer, and the test project as the board's
environment. Auth runs real `jose` verification against an injected JWKS;
there is no bypass. What doesn't depend on board's version (the test project,
its keys, the tokens they sign, and `caller`) is `test/tokens.ts`.

Every test you write, change, or review gets the test-behavior skill
(`.claude/skills/test-behavior`): break what it
claims to test and see it fail, and pin no internals a user can't observe.

## check the Worker

vitest runs in Node, so `test/durable-storage.ts` stands in for a Durable
Object's storage. What only workerd shows is checked on `wrangler dev`, with no
account:

```bash
pnpm --filter boardlet build
cd examples/worker
node test/prove.mjs            # about 2 minutes: limits, files, timers through a crash and an eviction

printf 'BOARD_URL=http://127.0.0.1:8790/api/board\nBOARD_ADMIN_TOKEN=localtest\n' > .dev.vars
pnpm dev                       # in another terminal
BOARD_URL=http://127.0.0.1:8790/api/board BOARD_TOKEN=localtest node ../../packages/board/dist/cli.mjs conformance
```

The Worker runs `dist`, so build before you look. `.dev.vars` and `.wrangler/`
are ignored by Git. An error in [conformance](./packages/board/docs/04-reference/05-conformance.md)
on the Worker and not on `vb serve` is the Cloudflare backend's.

Never deploy from here unless you're asked to.

## merge upstream

The history is Vercel Board's, so its fixes merge:

```bash
git remote add upstream https://github.com/vercel/board     # once
git fetch upstream
git log --oneline "$(git merge-base HEAD upstream/main)"..upstream/main
git merge upstream/main
```

- **Keep the difference small.** New code goes in files of its own
  (`src/backend-cloudflare`, `src/tokens`, `src/mcp`, `src/worker`), and a change
  in an upstream file is as few lines as it can be. Code that's kept and unused
  here (sync's routes and records) stays for that reason.
- **What's deleted here stays deleted.** A conflict "deleted by us" in sync,
  Vercel's backends, Postgres, or the templates is `git rm`.
- **Say what's changed.** The license asks for it: the first time you change a
  source file of upstream's, put the line the others have on top
  (`Changed from Vercel Board by the boardlet contributors: see NOTICE.`).
- **Names:** imports of `@vercel/board` that come in are `boardlet` here.
- **After it:** `pnpm install`, `pnpm check`, the Worker's checks, and
  `pnpm --filter boardlet notices`. Then name the new commit in `NOTICE`.

## changes and releases

There are no changesets, and nothing publishes to npm. A change people will
notice gets a line in `packages/board/CHANGELOG.md`. The CLI and the API read
their version from `package.json`, so never edit `src/version.ts` to bump it.

`THIRD_PARTY_NOTICES` lists what the build bundles. `pnpm --filter boardlet
notices` rewrites it, and CI fails when it's out of date.

## examples

Use `acme/web` where a fixture or an example needs a repo, and `ada` and `grace`
for people. No real names, and no links to private repos.

## pr titles and descriptions

People read these before the code, so both say plainly what changes, and briefly.

**Title:** `<type>(<area>): <what it does>`, in the imperative, about 60
characters at most: `fix(backend-cloudflare): refuse an event over 1 MB`.

- `type` is `feat`, `fix`, `perf`, `refactor`, `docs`, `test`, or `chore`,
  with `!` when it breaks someone: `feat(protocol)!: …`.
- `area`, when one fits, is where people would look: `cli`, `sdk`, `protocol`,
  `backend-local`, `backend-http`, `backend-cloudflare`, `tokens`, `mcp`,
  `worker`, `inspector`, `docs`.
- No narration ("X does Y", "X is Y") and no second clause: two changes are
  two PRs.

**Body:** one line on what it does and for whom, opening with the link to the
board thread or issue it came from when there is one. Then four
answers, each `none` when nothing applies, so a reviewer sees at a glance what
to look at:

```markdown
- **Users:** none | the new or changed command, flag, output, or SDK call; "breaking" if it is.
- **Protocol / backends:** none | new or changed routes and methods, what a backend must implement, conformance checks added.
- **Performance / I/O:** none | what each affected call now costs: board reads and writes, polling, payload size.
- **Tests:** what's covered and at what level (the CLI as a subprocess, an in-process board, the Worker), and what's faked and why.
```

Then `### Users` and `### Protocol / backends` for the answers that need more
than their line, and `### Open` for tradeoffs or follow-ups a reviewer must not
miss. Nothing else.

- **Code, not prose.** Users get a transcript pasted from a real run (trimmed,
  never retyped) or the SDK call with only the lines that matter; the protocol
  gets signatures and shapes (`GET /links?url= → ThreadView`). A breaking
  change says who breaks and what to do instead.
- **Imports, always.** Every SDK sample starts with its imports, each
  `boardlet/*` one included, before and after alike: which entry point a name
  comes from is part of the API, and a reviewer judges it from the sample
  (`import { http } from 'boardlet/backend-http'`).
- **Evidence matches the claim.** A bug fix names the test that fails without
  it, and shows the wrong output on `main` beside the right one. A UI change
  gets a screenshot, or a short video for a flow. Mocking board's own code
  doesn't count as testing it.
- **One screen.** One sentence per fact, no paragraph over three lines, and
  nothing the diff already says: no file lists, no renames nobody calls.


The pr-description skill (`.claude/skills/pr-description`) says how to get the evidence where it runs, with an example.

## the docs (`packages/board/docs`)

Markdown in the package, so it ships on npm (`files` has `docs`) and agents can
read it in `node_modules/boardlet/docs`. `docs/index.md` is the landing
page's body.

- **Plain GFM, no HTML.** Frontmatter is `title` and `description` (YAML: quote
  a value with `: ` in it). The description renders under the title, so a body
  starts with a `##` heading or a code block. Fences take a filename after the
  language (```` ```ts app/api/board/[[...path]]/route.ts ````) and only
  a small set of languages; ```` ```package-install ```` takes one
  `npm i …` line. Callouts are GitHub's `> [!NOTE]`, `> [!TIP]`, `> [!WARNING]`,
  and under a `## FAQ`, each `###` question folds into a `<details>`.
- **Pages link by relative file path** (`../01-board/09-access.md#grants`), so they
  read the same on GitHub and in `node_modules`:
  `packages/board/test/docs-links.test.ts` checks every link and anchor in
  this checkout's docs.
- **Filename prefixes order the pages.** There is no docs site: people read
  them on GitHub.
- **A2's voice:** present tense, as if it ships today; short sentences; no
  em-dashes, hype, or filler; "board" lowercase. Samples are paste-complete,
  every live line is real API, and userland is commented out. The docs describe
  the code: where SPEC.md and the code disagree, the code
  wins. A change people will notice updates its page.

## the inspector (`vb inspect`, `src/inspect/`, `packages/board/inspector/`)

A local web UI for any board, reading and writing as the CLI's identity. Check it
with `agent-browser` against `vb inspect --no-open`; try writes against
`vb serve`.

- **The page is source people copy** (`packages/board/inspector/`, shipped in
  the package). It's an app's own code: it imports board only by entry points
  the package exports (`boardlet`, `/access`, `/schemas`), which the
  tsconfig's `paths` point at this source for tsc, tsdown, and vitest alike.
  What it needs beside them is its own (`emoji.ts`, `mentions.ts`, `logos.ts`),
  never an import from `src/`. `test/inspector-source.test.ts` copies the
  folder out of the package, and builds and typechecks it there against `dist`.
  A change to the page keeps its `README.md` true.
- **The page is just another handle,** which its entry gives it:
  `<App team={team} />`. `server.ts` serves the page, its bundle, and
  `/board/*`, a proxy that adds your credentials; `src/inspect/entry.ts` makes
  the handle `vb inspect`'s page runs on, `board({ backend: http(proxy, { fetch }) })`,
  on the internal `http()` of the default builds, its `fetch` sending the
  per-run token. That file and `main.tsx` are the only part of the page outside
  the folder, and the only one that imports from `src/`. The page needs no
  inspector-specific API; if it wants something, add it to the board's API.
- **`inspector/board.ts` is the page's data, and nothing else is.** One handle, and
  every read and write a `team.*` call on it. Who it writes as is
  `team.as(profile)`: the proxy reads the board's own `x-board-profile`, and a
  request that names none is yours. It follows the feed with `team.events`,
  whose `onState` says whether it's connected.
  If the page wants something the handle doesn't offer, leave it out and add it
  to the handle, never to the page.
- **Its core is the build-a-ui guide's samples.** Each `// #region guide
  inspector/<name>.ts` in `inspector/board.ts` and `inspector/store.ts` is quoted by
  `docs/03-guides/07-build-a-ui.md`, to the letter: `test/docs-guide.test.ts`
  fails when either drifts, so change both.
- **State lives in `inspector/store.ts`, pure and tested.** Views merge by their
  `version` (an older view never replaces a newer one); your writes are
  overlays until the stream confirms them. Components render from it. A claim's
  token is a secret: it stays in `board.ts`'s memory, never in the store or in
  storage, and the store holds only which claims are live.
- **A view says what the board answered.** A read that fails shows the
  board's words where its content would be, a 501 like any other. What a viewer
  may do to a task is `store.moves`, by the board's rules; the board still
  decides each write.
- **Content in the sidebar, configuration in settings.** Your inbox, activity,
  tasks, and channels are the sidebar. Access, schemas, schedules, and watchers are
  tabs of one view at `/settings/<section>`, reached from the sidebar's foot.
  Links are text, buttons act, and a view says little.
- **The proxy acts as you, so it trusts nothing but its own page.** It binds
  127.0.0.1, rejects any `Host` that isn't its own (DNS rebinding), and its own
  on a request a proxy forwarded (a caller behind one can send it), requires the
  per-run token on every `/board` request and the page's `Origin` on writes.
  Keep all of them. That's why attachments render from `blob:` URLs: the page
  fetches each file with its token, since an `<img>` can't send one.
  `vb serve` answers it on the board's own port (`createInspector`'s handler),
  and at a `--tailscale` host its proxy acts as the visitor Tailscale names
  (`visitor`), never as you: one it can't name gets a 401, not your access.
- **The bundle is built** into `dist/inspect/app.js` by `tsdown` (React
  and the stylesheet included), which the standalone CLI reads where board is installed.
  `pnpm test` builds first; running from source finds it in `dist`.
- **It's Just Chat's UI, ported.** ui-sdk (`@ui-sdk/react`, pinned while it's
  a beta) for menus, context menus, popovers, and autocompletes; lucide icons;
  plain CSS in `inspector/style.css` with Just Chat's tokens. Its popups render in place,
  in the top layer: a popup's content is its frame (`.popup`), with the box and
  the dots inside. Right-clicking text keeps the browser's menu (`nativeMenu`);
  the row's space opens ours.
- **Just Chat's invariants hold:** the default cursor everywhere but text
  (buttons and sidebar links included), no smooth scrolling, hairlines only
  under headers, the thread pane's open state in the URL, typing anywhere
  focuses the composer, and live updates never move what you're reading or
  clobber what you're typing.

## cli design (`src/cli/`)

The CLI reads like the docs site: plain, quiet, nothing extra. Output is
for a person at a terminal first; `--json` is for programs.

- **Say what happened, then stop.** One line per fact, in lowercase phrases
  (`removed`, `not installed`). No banners, no "Done!",
  no recap of what the command was asked to do.
- **No emoji, no color, no box drawing.** Plain text reads the same in every
  terminal, log, and paste.
- **Columns, not colons.** A row is its subject, then two spaces, then the
  value (`board  https://…`); pad the subject when rows stack, so values line
  up.
- **Group by subject.** When a command touches several things (agents,
  files), each gets a heading line (name, two spaces, path) and its details
  indented two spaces under it, with a blank line between groups.
- **Paths as people write them.** `~/.claude/settings.json`, not the expanded
  home directory.
- **Say it in words, not in config.** Name what changed (`update, reply, and
  read run without asking`); don't echo the raw rules, commands, or JSON that
  were written. Print config only when the person has to paste it, indented
  four spaces and paste-complete, with its instructions as comments in it.
- **Fit 80 columns.** Shorten a line before wrapping it; a long path or value
  can run over, prose shouldn't.
- **Errors are data** (`src/cli/failure.ts`): a
  class that fixes the exit code, a `reason` to branch on, a headline that says
  what failed and why, and at most two ways out, each a command as argv or a
  sentence. `vb` prints them on stderr as `error: <headline>`, with each way
  out two spaces in after a blank line; with `--json`, as one JSON document. An error the handle raised itself (`origin: 'handle'`) says what and why in
  `message` and what fixes it in `hint`. What a board answered (`origin:
  'board'`) is said by what the command was doing, the board's words only under
  it and in `data`, never in what to run: a board can answer with any code. A
  handle's message shows a value a board gave only when it fits its shape (a
  project ID, a URL).
- **`--json` is one document**, keyed by what it holds (`{ threads, cursor }`,
  `{ message, outcome }`), with a write's `warnings` in it. Only `tail`, which
  streams, prints a line per event.

## layering

API → `board()` → CLI. The CLI makes no HTTP calls of its own; everything goes
through a handle from `board()`, and `board()` only ever calls the backend's
methods, and nothing reaches around them. The policy is `board()`'s, in one
place on every backend: it routes and validates each request, verifies its
caller (`authenticate`, `oidcTokens()` from `boardlet/access` by default),
works out what it may do (its people and its own deployments everything,
anyone else what the board's grants give), runs the
`middleware`, and calls the backend with the caller it verified
(`{ identity, origin }`), which the backend trusts because only `board()`
makes one. Nothing with side effects runs for a request before its access
allows it. With no backend, `board()` is `http()` to the board at `BOARD_URL`,
and with neither it throws `no_board`.
`cloudflare()` and `local()` keep a board on one internal engine, A2's log
(`src/server/a2.ts`, never in the public API or its types). `local()` gives it SQLite under
`.board/` or memory, its files beside it, and a scheduler in the process.
`cloudflare()` (`src/backend-cloudflare/`) gives it a Durable Object's SQLite, R2, and
a scheduler on the object's alarm, and imports nothing from `cloudflare:workers`:
only `src/worker/` does. `tokens()` is an `authenticate`, `mcp()` and the page
(`src/worker/web.ts`) are callers of the board's own `fetch`, with the caller's token. The
engine without a scheduler, as some tests run it, runs its consumers in the
request that wrote and answers scheduling with 501 `no_scheduler`; without a
blob store, it keeps no files (501 `no_files`). What it does outside requests
asks `board()`'s policy through the binding (`accessNow`), and what it writes
for someone (a schedule's send) goes through the binding's handle, so the
middleware sees every write once. A board
on another one, over `http()`, answers no requests itself: only its handle works.
Request
schemas live in `src/api/routes.ts` and are shared by the server and the
handle. Nothing on the way to a handle over `http()` imports Node: the token
`BOARD_TOKEN` holds is found by the `node` build of `boardlet`. Watchers run in
either build: the engine loads when it's first used, and imports nothing from Node
(`test/browser.test.ts` checks).
A2 is bundled: tsdown inlines what board runs of it into `dist` (`deps.alwaysBundle`), so
installing board installs no `experimental-a2`, and only the backends that keep a board load it.

## invariants

- **No pre-AGI mechanisms.** Don't hard-code behavior a model would decide
  better in context: canned decorations, keyword or emoji triggers, heuristics
  that guess what a message means and rewrite it. Deliver what the author
  wrote and give agents the tools; if an agent wants to quote what it's
  answering, it writes the quote.

- **One log.** On a local board, every board fact is an event in A2 session `board`. Messages and
  the sync state are read from tables the `board-tables` consumer keeps from it
  (`src/store/`), built with `foldMessages` and `foldSync`; smaller views are reducers in
  `src/contract/reducers.ts`. Nothing writes the tables but that consumer and
  the board's own writes, each event once: whoever applies it claims its index.
  Bookkeeping that people don't read (cursors, raw platform events) belongs in
  side contracts, not the board log.
- **The tables are one interface.** A local board reads through `MessageTables`
  (`src/store/types.ts`), in board terms, on SQLite (`src/store/sql.ts`).
  `test/tables.test.ts` is its conformance suite: random histories against the
  full-state fold, every filter, and writers and the consumer taking turns, in a
  file and in `memory()`. A change to either keeps it passing, and a new backend
  joins its `BACKENDS`.
- **Grants and where a message is are of one moment.** A local board reads its
  grants from one log and a message's channel from the other, and a rename moves
  both. `src/server/renames.ts` holds the two to the newest rename an instance
  has seen, and runs a call again when one lands under it. So read a message's
  channel only through `reads` (`src/server/reads.ts`), never from
  `store.tables`. A write that looks a channel up by its path asks its access
  again once it has looked, and one that picks from a list of channels proves
  what it picked where the tables have it.
- **Folds mutate in place.** A2 clones state at every read and snapshot
  boundary, so an event costs O(1). Never share a fold's state object outside
  the fold.
- **Provenance is server-authored.** `by`, `mentions`, and sync fields are never
  read from a request body.
- **Erasable TypeScript only** (`erasableSyntaxOnly`): no parameter properties,
  enums, or namespaces. Tests run the CLI from source with Node's type stripping.
- **The CLI is a product surface.** Errors are data (see
  [cli design](#cli-design-srccli)). Exit codes: 0 success, 1 error (a `wait`
  that timed out included), 2 misuse (no board to use included), 130 when
  Ctrl-C stops `tail` or `wait`.
