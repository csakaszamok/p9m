import fs from 'node:fs'
import { writeFileAtomic } from './atomicWrite'
import { userConsoleMode } from './userHost'

/**
 * Each account's choices (by e-mail; "admin" for the local admin): the Simple or Advanced view, the light or dark theme.
 * A user's view (USER_CONSOLE=advanced) is kept apart from an admin's: a user's from before 0.13.0 stays unused.
 */
export type View = 'simple' | 'advanced'
export type Theme = 'light' | 'dark'
type Prefs = { view?: View; user_view?: View; theme?: Theme }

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

/** The admin; a user only with USER_CONSOLE=advanced: with true their session may call only what Simple needs (services/principal.ts). */
export function canSwitchView(role: 'user' | 'admin', env: NodeJS.ProcessEnv = process.env): boolean {
  return role === 'admin' || userConsoleMode(env) === 'advanced'
}

/** The admin: Advanced until they choose. Users: Simple, and with USER_CONSOLE=advanced what they chose there. */
export function viewOf(sub: string, role: 'user' | 'admin', file = defaultFile(), env: NodeJS.ProcessEnv = process.env): View {
  if (!canSwitchView(role, env)) return 'simple'
  const prefs = read(file)[sub.toLowerCase()]
  if (role !== 'admin') return prefs?.user_view === 'advanced' ? 'advanced' : 'simple'
  return prefs?.view === 'simple' ? 'simple' : 'advanced'
}

export function setView(sub: string, view: View, role: 'user' | 'admin', file = defaultFile()): void {
  update(sub, prefs => role === 'admin' ? { ...prefs, view } : { ...prefs, user_view: view }, file)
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
