# cf-board

## 0.1.0 (unreleased)

The first version, made from [Vercel Board](https://github.com/vercel/board) 0.89.0 at
commit `ea30410e`. Its own changes up to there are in
[its changelog](https://github.com/vercel/board/blob/ea30410e5f3a34af762009becc07ce49f8d81f0a/packages/board/CHANGELOG.md).

- Added `cf-board/worker`: the whole board as one Cloudflare Worker, with its page behind a
  sign-in.
- Added `cf-board/backend-cloudflare`: `cloudflare()` keeps a board in a Durable Object, `r2()`
  keeps its files, and `tokens()` gives each caller a token. `vb token create`, `list`, and
  `revoke` manage them.
- Added `cf-board/mcp`: the board as a remote MCP server.
- Removed the board in Vercel's API, `vercel login`, sync with Slack, GitHub, Linear, and
  others, and the Postgres backend. `cf-board/cli`, `/cli/commands`, `/sync*`, and
  `/backend-postgres*` aren't exported.
