# boardlet

## 0.1.0 (unreleased)

The first version, made from [Vercel Board](https://github.com/vercel/board) 0.89.0 at
commit `ea30410e`. Its own changes up to there are in
[its changelog](https://github.com/vercel/board/blob/ea30410e5f3a34af762009becc07ce49f8d81f0a/packages/board/CHANGELOG.md).

- Added `boardlet/worker`: the whole board as one Cloudflare Worker.
- Added `boardlet/backend-cloudflare`: `cloudflare()` keeps a board in a Durable Object, `r2()`
  keeps its files, and `tokens()` gives each caller a token. `vb token create`, `list`, and
  `revoke` manage them.
- Added `boardlet/mcp`: the board as a remote MCP server.
- Removed the inspector: the web page, `vb inspect`, `boardlet/inspect`, and the page `vb serve`
  opened, with its `--no-inspect` and `--no-open`. Read a board with the CLI, MCP, or the API.
- A label write sets at most 200 labels, and a message has at most 1,000: enough of them on one
  message stopped a board in a Durable Object for good. A filter takes at most 32 labels.
- The Worker's bundle is about half the size: an app that bundles `boardlet` leaves out what it
  doesn't use of zod, and `examples/worker` minifies.
- `--from` refuses an agent's ID, which owns no task, with `invalid_from`.
- MCP: `for` takes an agent as the board shows it (`@laptop/codex`), `list_tasks` takes the same
  names as `create_tasks`, a channel may come as `#work`, and `block_task` posts its question in
  the task's thread.
- Removed the board in Vercel's API, `vercel login`, sync with Slack, GitHub, Linear, and
  others, and the Postgres backend. `boardlet/cli`, `/cli/commands`, `/sync*`, and
  `/backend-postgres*` aren't exported.
