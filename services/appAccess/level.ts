import { subAllowed, hubAllowed } from '../allowlist'
import { hubEnabled } from '../hub/config'
import { allowedBy } from './allow'

/** Who opens an app's web address: anyone, whoever has a client certificate for its sandbox (decide.ts: no sign-in), anyone who can sign in to this Purgatorium, the people its p9m.allow
 * names (signed in on the Hub), or its sandbox's owner. */
export type Access = 'public' | 'certificate' | 'domain' | 'invited' | 'owner'
const LEVELS: Access[] = ['public', 'certificate', 'domain', 'invited', 'owner']
const parse = (v: string | undefined): Access | null => {
  const t = (v ?? '').trim().toLowerCase()
  return (LEVELS as string[]).includes(t) ? t as Access : null
}

/** APPS_ACCESS_DEFAULT, owner when unset (an app is opened up on purpose, not by forgetting a label);
 * an unknown value is owner too (closed, not open). */
export function accessDefault(env: NodeJS.ProcessEnv = process.env): Access {
  if (!env.APPS_ACCESS_DEFAULT?.trim()) return 'owner'
  return parse(env.APPS_ACCESS_DEFAULT) ?? 'owner'
}

/** An app's p9m.access label; none or empty: the default; anything else: owner, and invalid (a Details warning). */
export function accessOfLabel(label: string | undefined, env: NodeJS.ProcessEnv = process.env): { access: Access; invalid: boolean } {
  if (!label?.trim()) return { access: accessDefault(env), invalid: false }
  const a = parse(label)
  return a ? { access: a, invalid: false } : { access: 'owner', invalid: true }
}

export function mostRestrictive(levels: Access[], env: NodeJS.ProcessEnv = process.env): Access {
  if (!levels.length) return accessDefault(env)
  return levels.reduce((a, b) => LEVELS.indexOf(b) > LEVELS.indexOf(a) ? b : a)
}

export interface Viewer { sub: string; role: 'user' | 'admin' }

/** allow: the app's p9m.allow, for invited (the owner and the admin always; listed people only while the Hub's
 * lists allow them; without the Hub, invited is owner) */
export function mayOpen(access: Access, viewer: Viewer | null, owner: string, env: NodeJS.ProcessEnv = process.env, allow: string[] = []): boolean {
  if (access === 'public') return true
  // Nobody by signing in
  if (access === 'certificate') return false
  if (access === 'invited' && !hubEnabled(env)) access = 'owner'
  if (access === 'invited') {
    if (!viewer) return false
    if (viewer.role === 'admin' || viewer.sub.toLowerCase() === owner.toLowerCase()) return subAllowed(viewer.sub, viewer.role, env) || hubAllowed(viewer.sub, env)
    return hubAllowed(viewer.sub, env) && allowedBy(viewer.sub, allow)
  }
  if (!viewer || !subAllowed(viewer.sub, viewer.role, env)) return false
  if (viewer.role === 'admin') return true
  if (access === 'domain') return true
  return viewer.sub.toLowerCase() === owner.toLowerCase()
}
