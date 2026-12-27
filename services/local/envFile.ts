/**
 * .env, changed line by line: what the user wrote into it stays. It is read as docker compose reads it, but for what
 * compose would work out (a variable after $; in double quotes \a \b \f \n \r \t \v and \0) and for a value over
 * several lines. The first two are refused when the value is used, rather than read otherwise than compose does.
 */
import { Refused, text as texts } from './texts'

// KEY=value, and KEY: value, which compose takes too
const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*[=:](.*?)\r?$/

/** null: compose would read something else than what is written */
function readValue(raw: string): string | null {
  const v = raw.trim()
  const single = /^'((?:\\'|[^'])*)'/.exec(v)
  if (single) return single[1].replace(/\\'/g, "'")
  const double = /^"((?:\\.|[^"\\])*)"/.exec(v)
  // Without the pairs \\, a backslash that is left is one compose works out, if such a letter follows it
  if (double) return /\$|\\[abfnrtv0]/.test(double[1].replace(/\\\\/g, '')) ? null : double[1].replace(/\\(["\\])/g, '$1')
  const comment = v.indexOf(' #')
  const bare = comment < 0 ? v : v.slice(0, comment).trimEnd()
  return bare.includes('$') ? null : bare
}

class Env extends Map<string, string> {
  readonly unreadable = new Set<string>()
  override get(key: string): string | undefined {
    if (this.unreadable?.has(key)) throw new Refused(texts.unreadable(key))
    return super.get(key)
  }
}

/** The last line of each name. get refuses a value that cannot be read as compose reads it */
export function readEnv(text: string): Map<string, string> {
  const out = new Env()
  for (const line of text.split('\n')) {
    const m = LINE.exec(line)
    if (!m) continue
    const value = readValue(m[2])
    if (value === null) out.unreadable.add(m[1]); else out.unreadable.delete(m[1])
    out.set(m[1], value ?? '')
  }
  return out
}

/** A value as compose gives it back unchanged: bare where it can be, so that it reads as it is */
function writeValue(key: string, v: string): string {
  // Compose puts other variables in the place of $, and a line break ends the value: neither is written
  if (/[$\r\n]/.test(v)) throw new Error(`.env cannot hold the value of ${key}: it has a $ or a line break`)
  if (v === v.trim() && !/^["'#]| #/.test(v)) return v
  // In single quotes everything is as written, but for a quote; a backslash at the end would take the closing one
  if (!v.includes("'") && !v.endsWith('\\')) return `'${v}'`
  return `"${v.replace(/["\\]/g, '\\$&')}"`
}

/** Changes and adds only what set names; every other line, comment and order stays */
export function writeEnv(text: string, set: Record<string, string>): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const added = new Set(Object.keys(set))
  const lines = text.split('\n').map(line => {
    const key = LINE.exec(line)?.[1]
    if (key === undefined || !Object.hasOwn(set, key)) return line
    added.delete(key)
    return `${key}=${writeValue(key, set[key])}${line.endsWith('\r') ? '\r' : ''}`
  })
  let out = lines.join('\n')
  if (added.size && out && !out.endsWith('\n')) out += eol
  for (const key of added) out += `${key}=${writeValue(key, set[key])}${eol}`
  return out
}
