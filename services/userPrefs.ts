import fs from 'node:fs'
import { writeFileAtomic } from './atomicWrite'

/** Each account's choices (by e-mail; "admin" for the local admin): the Simple or Advanced view, the light or dark theme. */
export type View = 'simple' | 'advanced'
export type Theme = 'light' | 'dark'
type Prefs = { view?: View; theme?: Theme }

const defaultFile = () => process.env.USER_PREFS_FILE ?? '/app/data/user-prefs.json'

function read(file: string): Record<string, Prefs> {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Prefs> } catch { return {} }
}

function update(sub: string, change: (prefs: Prefs) => Prefs, file: string): void {
  const all = read(file)
  const key = sub.toLowerCase()
  all[key] = change(all[key] ?? {})
  writeFileAtomic(file, JSON.stringify(all))
}

/** Only the admin: a user's session in the console may call only what Simple needs (services/principal.ts). */
export function canSwitchView(role: 'user' | 'admin'): boolean {
  return role === 'admin'
}

/** Users: Simple, whatever they chose before 0.13.0. The admin: Advanced until they choose. */
export function viewOf(sub: string, role: 'user' | 'admin', file = defaultFile()): View {
  if (!canSwitchView(role)) return 'simple'
  return read(file)[sub.toLowerCase()]?.view === 'simple' ? 'simple' : 'advanced'
}

export function setView(sub: string, view: View, file = defaultFile()): void {
  update(sub, prefs => ({ ...prefs, view }), file)
}

/** The theme the account chose; null until then, and the browser follows the device's setting. */
export function themeOf(sub: string, file = defaultFile()): Theme | null {
  const t = read(file)[sub.toLowerCase()]?.theme
  return t === 'light' || t === 'dark' ? t : null
}

/** system forgets the choice. */
export function setTheme(sub: string, theme: Theme | 'system', file = defaultFile()): void {
  update(sub, ({ theme: _, ...rest }) => theme === 'system' ? rest : { ...rest, theme }, file)
}
