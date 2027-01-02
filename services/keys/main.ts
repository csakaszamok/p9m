import dns from 'node:dns'
import net from 'node:net'
import path from 'node:path'
import { KEYS_PORT } from '../egress/envoyConfig'
import { egressNet } from '../egress/net'
import { keptOf } from './given'
import type { Reach, Ways } from './p9m'
import { keysServer } from './server'
import { askOps, serveOps } from './socket'
import { Store } from './store'
import { fileVault } from './vault'
import { KEYS_SCHEMAS, keysSocketPath, webSocketPath, type Api, type KeysOps, type WebOps } from './wire'

/** For the owners; the log has why */
export const PROBLEM = 'The keys on the server do not open, so none is used and none is taken. Nothing in them is changed: your admin finds why in the log of p9m-keys'

/** What the web may ask of the keys: never for a secret */
export const keysOps = (store: Store, web: Api<WebOps>, ways: Ways = { lookup: async host => (await dns.promises.lookup(host, { family: 4 })).address }): { [K in keyof KeysOps]: (args: KeysOps[K]['in']) => KeysOps[K]['out'] | Promise<KeysOps[K]['out']> } => ({
  'keys.list': ({ owner }) => ({ problem: store.problem, keys: store.list(owner) }),
  async 'keys.set'({ owner, id, name, uses, given }) {
    if (store.problem) return { error: PROBLEM }
    if (!given) return store.set(owner, id, name, uses, null)
    // Another p9m server is asked before its token is kept: only if a sandbox it is for may go there itself
    const allowed: Reach = async (s, address) => {
      for (const u of uses) if (await web.call('may', { ...u, owner, ...s, address })) return true
      return false
    }
    if (given.kind === 'p9m' && !uses.length) return { error: 'Tick at least one sandbox: the other server is asked whose token this is, and only where a sandbox of yours may go itself' }
    const kept = await keptOf(given, ways, allowed)
    return 'error' in kept ? kept : store.set(owner, id, name, uses, kept)
  },
  'keys.remove': ({ owner, id }) => store.remove(owner, id),
  'keys.use': ({ id, use, ...w }) => store.tick(w, id, use),
  'forget': ({ name }) => store.forget(name),
})

/** The keys as they are on the disk; with why not, when they do not open: then the service runs without them, and says so */
export function openStore(env: NodeJS.ProcessEnv = process.env): Store {
  const file = path.join(env.P9M_KEYS_STORE || '/var/lib/p9m-keys', 'keys.bin'), key = path.join(env.P9M_KEYS_MASTER || '/var/lib/p9m-keys-master', 'master.key')
  try { return new Store(fileVault(file, key)) } catch (err) { return new Store(null, err instanceof Error ? err.message : 'the keys on the disk cannot be read') }
}

/**
 * The p9m-keys container: the keys the users gave for their sandboxes. It listens for the sandboxes on its
 * address on egress-net alone, and for the web on a socket.
 */
export async function runAsProcess(): Promise<void> {
  const store = openStore()
  if (store.problem) console.error(`[keys] ${PROBLEM} (${store.problem})`)
  const web = askOps<WebOps>({ path: webSocketPath() })
  const server = keysServer({ store, web })
  const host = egressNet().keys
  if (!net.isIPv4(host)) throw new Error('no address on egress-net')
  const own = await serveOps<KeysOps>({ path: keysSocketPath(), schemas: KEYS_SCHEMAS, ops: keysOps(store, web) })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(KEYS_PORT, host, resolve) })
  console.log('[keys] ready')
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { store.flush(); server.close(); own.close(); process.exit(0) })
}
