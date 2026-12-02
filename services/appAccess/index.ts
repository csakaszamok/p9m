import { rawNameOf } from '../naming'
import { appsDomain } from '../domains'
import type { AccessMap, AllowMap } from '../appLinks'
import type { HostAccess } from './hosts'

/**
 * Every app address's level and owner, in memory: forwardAuth asks for every request of a non-public app (each script
 * and image), and must not read the disk or ask Docker for it. Rebuilt in the background every 10 s from the levels
 * the labels give; an address not in it (a sandbox just created, an app just added) is looked up the slow way.
 */
export interface IndexDeps {
  sandboxes: Array<{ name: string; owner: string }>
  /** Every app's level by its link name, as last read from the labels */
  accessOf: (name: string) => AccessMap | null
  /** Every invited app's p9m.allow by its link name, as last read from the labels */
  allowOf?: (name: string) => AllowMap | null
  /** Its granted short labels in use, each → the prefixed link name of its app */
  shortsOf?: (name: string) => Record<string, string> | null
  env: NodeJS.ProcessEnv
}

let labels = new Map<string, HostAccess>()
let domain = ''

export function rebuildIndex(d: IndexDeps): void {
  const next = new Map<string, HostAccess>()
  const raws = d.sandboxes.map(s => rawNameOf(s.name)).filter((r): r is string => !!r)
  for (const { name, owner } of d.sandboxes) {
    const lists = d.allowOf?.(name) ?? {}
    for (const [label, access] of Object.entries(d.accessOf(name) ?? {})) {
      const allow = lists[label]
      next.set(label.toLowerCase(), { sandbox: name, owner, access, ...(Array.isArray(allow) && allow.length ? { allow } : {}) })
    }
    for (const [short, label] of Object.entries(d.shortsOf?.(name) ?? {})) {
      // Inside a sandbox's own prefix it is that sandbox's address, never a short one
      if (raws.some(r => short.toLowerCase().startsWith(`${r}-`))) continue
      const known = next.get(label.toLowerCase())
      // Never over another address (validation keeps them apart; a hand edit must not move one)
      if (known && !next.has(short.toLowerCase())) next.set(short.toLowerCase(), known)
    }
  }
  labels = next
  domain = appsDomain(d.env)
}

/** From memory: the address's access, or undefined when the index does not know it. */
export function indexed(host: string): HostAccess | undefined {
  if (!domain || !host.endsWith(`.${domain}`)) return undefined
  return labels.get(host.slice(0, -(domain.length + 1)))
}

export function _resetIndex(): void { labels = new Map(); domain = '' }
