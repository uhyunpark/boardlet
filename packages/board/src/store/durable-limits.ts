// What a Durable Object's SQLite takes less of than SQLite does elsewhere, and how a statement that
// asks for more is put. https://developers.cloudflare.com/durable-objects/platform/limits/
import { A2Error } from 'experimental-a2'

/** Bound parameters one statement takes. SQLite takes 32,766 elsewhere, which A2's log and the board's tables count on. */
const PARAMETERS_MAX = 100
/**
 * The largest value the board writes, in UTF-8 bytes: Cloudflare refuses a row over 2 MB, and the
 * columns beside it count too. `wrangler dev` takes more, so it never says.
 */
const VALUE_BYTES_MAX = 1_900_000
/**
 * The largest event the log takes. Well under a value's: the tables keep a message as its events left
 * it, and one the log took that they couldn't would hold up every event after it.
 */
const EVENT_BYTES_MAX = 1_000_000

const encoder = new TextEncoder()

/** A string literal, a list of parameters to look in, a `like` of one, or a parameter. */
const PARTS = /'(?:[^']|'')*'|\bin\s*\(\s*\?(?:\s*,\s*\?)*\s*\)|([\w.]+)\s+like\s+\?\s+escape\s+'\\'|\?/gi

/** The text a `%…%` pattern looks for, escaped with `\`, or null for a pattern that says more. */
function contained(pattern: unknown): string | null {
  if (typeof pattern !== 'string' || !/^%(?:[^\\%_]|\\[\\%_])*%$/s.test(pattern)) return null
  return pattern.slice(1, -1).replace(/\\([\\%_])/g, '$1')
}

/** `values` as JSON for SQLite's `json_each` and `->>`, whose text ends at a NUL: `nul` stands in for each one. */
const packed = (values: readonly unknown[], nul: string) =>
  JSON.stringify(values.map((value) => (typeof value === 'string' ? value.replaceAll('\u0000', nul) : (value ?? null))))
const hasNul = (values: readonly unknown[]) => values.some((value) => typeof value === 'string' && value.includes('\u0000'))
/** A private-use character none of `values` has. */
function standIn(values: readonly unknown[]): string {
  for (let code = 0xe000; code < 0xf8ff; code++) {
    const char = String.fromCharCode(code)
    if (!values.some((value) => typeof value === 'string' && value.includes(char))) return char
  }
  throw new Error('no character stands in for NUL')
}

/**
 * A statement with plain `?`s, as one a Durable Object takes, that means the same:
 * - a text search is `instr`, as a `like` pattern is at most 50 bytes there. Its text and column are lowercased already.
 * - over 100 parameters, each list of them (`in (?, ?, …)`) is one of JSON, and when that's still
 *   too many, as for rows inserted together, so is the whole statement's: one of them, or as many as
 *   its values' bytes take.
 */
export function withinLimits(sql: string, values: readonly unknown[]): { sql: string; values: unknown[] } {
  const max = /^\s*insert into a2_events/i.test(sql) ? EVENT_BYTES_MAX : VALUE_BYTES_MAX
  for (const value of values)
    // A character is at most 3 bytes, so most strings aren't counted.
    if (typeof value === 'string' && value.length * 3 > max && encoder.encode(value).byteLength > max) {
      const message = `this is over ${max / 1e6} MB, the most a board on Cloudflare keeps in one piece`
      // A2 snapshots its state aside and says nothing when that fails: the board is right without it, and slower to start.
      if (/^\s*insert into a2_snapshot/i.test(sql)) console.error(`[board] a snapshot isn't kept: ${message}`)
      // Refused as the request's fault: as the store's, whoever sent it would send it again.
      throw new A2Error('INVALID_PAYLOAD', message)
    }
  const many = values.length > PARAMETERS_MAX
  if (!many && !/\blike\s+\?/i.test(sql)) return { sql, values: [...values] }

  const bound: unknown[] = []
  let at = 0
  let text = sql.replace(PARTS, (part: string, searched: string | undefined) => {
    if (part.startsWith("'")) return part
    if (searched !== undefined) {
      const wanted = contained(values[at])
      bound.push(wanted ?? values[at])
      at++
      return wanted === null ? part : `instr(${searched}, ?) > 0`
    }
    const count = part === '?' ? 1 : part.split('?').length - 1
    const taken = values.slice(at, at + count)
    at += count
    if (!many || count === 1) {
      bound.push(...taken)
      return part
    }
    const nul = standIn(taken)
    bound.push(packed(taken, nul))
    return hasNul(taken) ? `in (select replace(value, '${nul}', char(0)) from json_each(?))` : 'in (select value from json_each(?))'
  })
  if (bound.length <= PARAMETERS_MAX) return { sql: text, values: bound }

  const nul = standIn(bound)
  // Together the values can be over what one parameter takes, each within it: then they go in several.
  const groups: unknown[][] = [[]]
  let bytes = 0
  const place = bound.map((value) => {
    const size = encoder.encode(packed([value], nul)).byteLength
    if (bytes + size > VALUE_BYTES_MAX && groups.at(-1)!.length > 0) {
      groups.push([])
      bytes = 0
    }
    bytes += size
    return `?${groups.length}->>${groups.at(-1)!.push(value) - 1}`
  })
  let nth = 0
  text = text.replace(PARTS, (part) =>
    part.startsWith("'")
      ? part
      : part.replace(/\?/g, () => {
          const value = `(${place[nth]})`
          return hasNul([bound[nth++]]) ? `replace(${value}, '${nul}', char(0))` : value
        }),
  )
  return { sql: text, values: groups.map((group) => packed(group, nul)) }
}
