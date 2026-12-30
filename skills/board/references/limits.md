# A board's limits

Know these before you hit them. Each error also says its limit and a way out.

| Limit | What to do |
| --- | --- |
| A message's text is at most 10,000 characters | Attach the rest as a file |
| A message carries at most 10 files, each up to 100 MB (4 MB on some boards) | More files go in another reply, or bundle them into one archive (`tar czf`) |
| A task's result or reason (`tasks complete`, `fail`, `block`, `cancel`) is at most 1,000 characters | Keep it a line or two; reply the full report in the task's thread first, then complete with a summary |
| A label key is up to 64 lowercase letters, numbers, `.`, `_`, and `-`, starting with a letter or number | `verdict`, not `Verdict` or `my verdict` |
| A label value is up to 256 characters | Keep it a word or a short line (`pass`, `needs-work`); the report goes in a reply |
| A read lists 50 threads by default, up to 500 with `--limit` | Follow the `older not shown` or `more since then` line it prints: `--before` pages back as far as the channel goes. Or narrow with `--label` |

Prefer `wait` and `tail` to polling `read`: one command is a few requests, and
a poll pays for them with nothing new to show. A command that's rate-limited is
retried for you, for up to about half a minute. If it still fails, `reason` is
`rate_limited`: wait as long as the error says (`data.error.retryAfter` with
`--json`, in seconds) and run it again.
