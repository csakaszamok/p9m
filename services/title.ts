import { readSandboxFileIfAny } from './sandboxFs'
import { sandboxDir } from './sandboxPaths'

/**
 * What a person calls a sandbox: shown beside its name, which stays what addresses, commands and backups go by. Optional,
 * and not unique. Kept in its directory (title.json). Reading only: the executor writes it (titleWrite.ts).
 */
export const TITLE_FILE = 'title.json'
/** In characters as a person counts them, more or less: an emoji of several signs counts as those */
export const TITLE_MAX = 60

/** Control characters, line breaks, and what turns the direction of the text around it: a title never changes how the rest reads */
const REFUSED = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u
/** Something to see: not only spaces and joiners */
const SEEN = /[^\p{Z}\p{C}]/u

/** A title as it is kept, '' for none; or why it cannot be one */
export function cleanTitle(v: unknown): { title: string } | { error: string } {
  if (v === null || v === undefined) return { title: '' }
  if (typeof v !== 'string') return { error: 'title must be a string' }
  // Far over the limit: not worth reading
  if (v.length > 1000) return { error: `title: at most ${TITLE_MAX} characters` }
  const title = v.normalize('NFC').trim().replace(/\p{Zs}+/gu, ' ')
  if (REFUSED.test(title)) return { error: 'title: one line of text, without control characters' }
  if (title && !SEEN.test(title)) return { error: 'title: nothing to see in it' }
  if ([...title].length > TITLE_MAX) return { error: `title: at most ${TITLE_MAX} characters` }
  return { title }
}

/** The title in a text nobody is there to correct (a folder's name, a backup): cut to length, '' when it cannot be one */
export function titleFrom(v: unknown): string {
  if (typeof v !== 'string') return ''
  const r = cleanTitle([...v.slice(0, 1000).normalize('NFC').trim().replace(/\p{Zs}+/gu, ' ')].slice(0, TITLE_MAX).join(''))
  return 'title' in r ? r.title : ''
}

/** The title title.json holds, '' for none or a damaged one: it is only shown */
export function titleInText(text: string | null): string {
  try { return titleFrom((JSON.parse(text ?? 'null') as { title?: unknown } | null)?.title) } catch { return '' }
}

export function titleIn(dir: string): string {
  try { return titleInText(readSandboxFileIfAny(dir, TITLE_FILE)) } catch { return '' }
}

/** '' for none, or no such sandbox */
export function titleOf(name: string): string {
  const dir = sandboxDir(name)
  return dir ? titleIn(dir) : ''
}
