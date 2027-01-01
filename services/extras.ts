import { appsDomain } from './domains'
import { publicScheme } from './publicPorts'
import { retiredTemplate } from './retiredTemplates'
import { listTemplates } from './templateLoader'

/** What a sandbox's template generated when it was made (before_script): passwords, and addresses of its apps. The panel and the API show it */
export const EXTRAS_FILE = 'extras.json'

/** By name: strings only; null when there is none or it is damaged. No error: one would quote the text */
export function extrasOf(text: string | null): Record<string, string> | null {
  let v: unknown
  try { v = JSON.parse(text ?? 'null') } catch { return null }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null
  return Object.values(v).every(x => typeof x === 'string') ? v as Record<string, string> : null
}

/**
 * Those of the sandbox `from` for the new one `to` (raw names) that holds its data: the passwords as they are, since the
 * data has them; an address of an app of its own as the new one's, here. extrasForCopy in clone-sandbox.mjs is the same.
 */
export function extrasForNew(extras: Record<string, string>, from: string, to: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(Object.entries(extras).map(([key, value]) => {
    const [all, label] = /^https?:\/\/([a-z0-9_-]+)\.[a-z0-9.-]+(?::\d+)?(?=[/?#]|$)/i.exec(value) ?? []
    if (!all || (label !== from && !label.startsWith(`${from}-`))) return [key, value]
    return [key, `${publicScheme(env)}://${to}${label.slice(from.length)}.${appsDomain(env)}${value.slice(all.length)}`]
  }))
}

/** For who restores a backup without them, of a sandbox whose template generates some (a removed one may have). null: nothing to say */
export const noExtrasNote = (template: string): string | null =>
  retiredTemplate(template) || listTemplates().some(t => t.name === template && t.before_script)
    ? 'The backup does not hold the passwords its template generated, so its panel shows none: those of the sandbox it was are still the ones in its data' : null
