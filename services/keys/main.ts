import dns from 'node:dns'
import net from 'node:net'
import { KEYS_PORT } from '../egress/envoyConfig'
import { egressNet } from '../egress/net'
import { addressText, checkGiven, ENTRIES_MAX, type Ways } from './p9m'
import { keysServer } from './server'
import { askOps, serveOps } from './socket'
import { Store } from './store'
import { KEYS_SCHEMAS, keysSocketPath, webSocketPath, type Api, type KeysOps, type WebOps } from './wire'

/** What the web may ask of the entries: never for a token */
export const keysOps = (store: Store, web: Api<WebOps>, ways: Ways = { lookup: async host => (await dns.promises.lookup(host, { family: 4 })).address }): { [K in keyof KeysOps]: (args: KeysOps[K]['in']) => KeysOps[K]['out'] | Promise<KeysOps[K]['out']> } => ({
  'github.get': w => store.github(w),
  'github.set': ({ token, repos, ...w }) => store.setGithub(w, token, repos),
  'github.remove': w => store.removeGithub(w),
  'servers.list': w => store.servers(w),
  async 'servers.set'({ entry, address, token, certificate, ...w }) {
    const found = await checkGiven({ address, token, certificate }, ways, (s, ip) => web.call('may', { ...w, ...s, address: ip }))
    if ('error' in found) return found
    if (!store.setServer(w, entry, { ...found, token, certificate })) return { error: `At most ${ENTRIES_MAX} servers for one sandbox` }
    return { address: addressText(found.server), sandbox: found.sandbox }
  },
  'servers.remove': ({ entry, ...w }) => store.removeServer(w, entry),
  'forget': ({ name }) => store.forget(name),
})

/**
 * The p9m-keys container: the tokens the owners gave for their sandboxes, in memory. It listens for the sandboxes on its
 * address on egress-net alone, and for the web on a socket.
 */
export async function runAsProcess(): Promise<void> {
  const store = new Store()
  const web = askOps<WebOps>({ path: webSocketPath() })
  const server = keysServer({ store, web })
  const host = egressNet().keys
  if (!net.isIPv4(host)) throw new Error('no address on egress-net')
  const own = await serveOps<KeysOps>({ path: keysSocketPath(), schemas: KEYS_SCHEMAS, ops: keysOps(store, web) })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(KEYS_PORT, host, resolve) })
  console.log('[keys] ready; no tokens are there until the owners give them')
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { server.close(); own.close(); process.exit(0) })
}
