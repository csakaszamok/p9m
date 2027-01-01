import type http from 'node:http'
import { decide } from '../egress/decide'
import { sandboxAt } from '../egress/gateways'
import { noteRefused } from '../egress/seen'
import { policyOf } from '../egress/settings'
import { whichSandbox } from '../sandboxSsh'
import { notePush } from './audit'
import { askOps, serveOps } from './socket'
import { keysSocketPath, WEB_SCHEMAS, webSocketPath, type Api, type KeysOps, type WebOps, type Which } from './wire'

/** This sandbox and no later one of its name; null: there is none, or it does not say when it was made */
export function which(name: string): Which | null {
  const w = whichSandbox(name)
  return w?.created ? { name, owner: w.owner, created: w.created } : null
}

/** What the web says to p9m-keys */
export const webAnswers: { [K in keyof WebOps]: (args: WebOps[K]['in']) => WebOps[K]['out'] } = {
  who({ ip, reach }) {
    const name = sandboxAt(ip), w = name && which(name)
    if (!name || !w) return null
    return { ...w, allowed: reach !== null && mayReach(name, reach) }
  },
  pushed(p) { notePush(p); return true },
  may({ name, owner, created, ...reach }) {
    const w = which(name)
    return w !== null && w.owner === owner && w.created === created && mayReach(name, reach)
  },
}

/** As the sandbox's own connection to that address by that name is judged and noted: one rule, whoever connects */
function mayReach(name: string, { host, port, address }: NonNullable<WebOps['who']['in']['reach']>): boolean {
  const v = decide({ ip: address, port, sni: host, names: [host] }, policyOf(name), new Date())
  if ('lookup' in v) return false
  if (!v.pass) noteRefused(name, { host, port }, v.reason)
  return v.pass
}

export const startKeysAnswers = (path = webSocketPath()): Promise<http.Server> => serveOps<WebOps>({ path, schemas: WEB_SCHEMAS, ops: webAnswers })

let client: Api<KeysOps> | null = null
/** p9m-keys, asked by the web. Rejects when it does not answer: in time enough for it to ask another server (CHECK_MS) */
export const keys = (): Api<KeysOps> => client ??= askOps<KeysOps>({ path: keysSocketPath(), timeoutMs: 15_000 })
/** For tests */
export const setKeys = (k: Api<KeysOps> | null): void => { client = k }
