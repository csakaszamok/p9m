import net from 'node:net'
import { KEYS_PORT } from '../egress/envoyConfig'
import { egressNet } from '../egress/net'
import { keysServer } from './server'
import { askOps, serveOps } from './socket'
import { Store } from './store'
import { KEYS_SCHEMAS, keysSocketPath, webSocketPath, type KeysOps, type WebOps } from './wire'

/** What the web may ask of the entries: never for a token */
export const keysOps = (store: Store): { [K in keyof KeysOps]: (args: KeysOps[K]['in']) => KeysOps[K]['out'] } => ({
  'github.get': w => store.github(w),
  'github.set': ({ token, repos, ...w }) => store.setGithub(w, token, repos),
  'github.remove': w => store.removeGithub(w),
  'github.forget': ({ name }) => store.forget(name),
})

/**
 * The p9m-keys container: the tokens the owners gave for their sandboxes, in memory. It listens for the sandboxes on its
 * address on egress-net alone, and for the web on a socket.
 */
export async function runAsProcess(): Promise<void> {
  const store = new Store()
  const server = keysServer({ store, web: askOps<WebOps>({ path: webSocketPath() }) })
  const host = egressNet().keys
  if (!net.isIPv4(host)) throw new Error('no address on egress-net')
  const own = await serveOps<KeysOps>({ path: keysSocketPath(), schemas: KEYS_SCHEMAS, ops: keysOps(store) })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(KEYS_PORT, host, resolve) })
  console.log('[keys] ready; no tokens are there until the owners give them')
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { server.close(); own.close(); process.exit(0) })
}
