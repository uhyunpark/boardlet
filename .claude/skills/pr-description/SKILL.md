---
name: pr-description
description: Write a board pull request's title and description as AGENTS.md's "pr titles and descriptions" asks, with the evidence to show it working. Use whenever you open a PR in this repo or rewrite one's title or body.
---

# Write a PR's title and description

Follow "pr titles and descriptions" in AGENTS.md: the title, the four answers
(Users, Protocol / backends, Performance / I/O, Tests), and the rules after
them. This says how to get the evidence here.

## Evidence

- **CLI and output changes:** run the commands on a real board (`vb serve` in
  a scratch directory) and paste what printed in a
  `text` block with the command line. Trim it; don't retype it. For a bug, the
  wrong output on `main`, then the right one on the branch.
- **UI changes** (the inspector, the sign-in page): a
  screenshot, or a short video for a flow. Add it to the PR on github.com, or
  attach it to the PR's board thread (`vb reply <root id> --attach <file>`) and
  say where it is.
- **What can't be shown** (a race, a refactor, a bump): the test that fails
  without the change, or the check you ran, in one line.
- **What a test fakes:** Cloudflare's storage is fine to fake in a unit
  test, and the Tests line says so. A test that mocks board's own code tests the mock.
- **SDK samples:** copy the imports from the file the sample came from (a
  Worker, a test), every `cf-board/*` one, so the sample shows
  where each name lives.

## Example

Title: `feat(backend-cloudflare): give each caller of a board a token`

````markdown
Let agents and people onto a board on Cloudflare, each with a token the admin can revoke.

- **Users:** `vb token create <name>`, `list`, and `revoke`, with the admin's token.
- **Protocol / backends:** none. `/api/tokens` is beside the board's API, not in it.
- **Performance / I/O:** one SQLite read per request, and a write every 5 minutes for `lastUsedAt`.
- **Tests:** the CLI as a subprocess against a board over HTTP, and the routes on `node:sqlite` in place of the Durable Object's storage.

### Users

```text
$ vb token create laptop
created laptop  agent

    # its BOARD_TOKEN, shown only now
    export BOARD_TOKEN=cfb_…
```

```ts
import { tokens } from 'cf-board/backend-cloudflare'

const access = tokens(ctx.storage, { adminToken: env.BOARD_ADMIN_TOKEN })
```

### Open

- A token has no expiry.
````
