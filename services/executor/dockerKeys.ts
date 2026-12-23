import fs from 'fs'
import path from 'path'
import { dockerHostName } from '../dockerAccess'
import { hostDomain } from '../domains'
import { assertNotHeld } from '../hold'
import { assertNotSealed } from '../lock'
import { writeSandboxFile } from '../sandboxFs'
import { sandboxParent } from '../sandboxPaths'
import { generateCertBundle } from '../tls'
import { letWebRead } from '../webUser'
import { dropInner } from './innerLink'
import { sandboxOps } from './sandboxOps'
import type { StartAnswer } from './types'

/** The sandbox's daemon.json with the p9m registry among its insecure registries; everything else
 * (a sysbox runtime's TLS settings) stays as it is. */
function withOwnRegistry(file: string): string {
  let cfg: Record<string, unknown> = {}
  try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown> } catch { /* none yet */ }
  const insecure = Array.isArray(cfg['insecure-registries']) ? cfg['insecure-registries'] as string[] : []
  const own = `registry.${hostDomain()}`
  cfg['insecure-registries'] = insecure.includes(own) ? insecure : [...insecure, own]
  return JSON.stringify(cfg, null, 2)
}

/**
 * New CA, server and client certificates (the old ones, and every export made with them, stop working) and the dockerd
 * settings. restart: then a restart so that dockerd loads them, which is answered; without it they load at its next
 * start. The CA key is never kept.
 */
export async function rotateDockerKeys(name: string, restart: boolean, usersDir = sandboxParent(name)): Promise<StartAnswer | null> {
  const dir = path.join(usersDir, name)
  // The restart at the end would be refused
  if (restart) { assertNotSealed(`${dir}/docker-compose.yml`); assertNotHeld(`${dir}/docker-compose.yml`) }
  const b = generateCertBundle(process.env.HOST_ADDRESS ?? '127.0.0.1', name, 2048, [dockerHostName(name)])
  // The sandbox could write its /certs before 0.12.22: never through what it may have put there
  const write = (sub: string, files: Record<string, string>) => {
    for (const [f, v] of Object.entries(files)) writeSandboxFile(dir, `certs/${sub}/${f}`, v, f === 'key.pem' ? 0o600 : 0o644)
  }
  write('server', { 'ca.pem': b.caCert, 'cert.pem': b.serverCert, 'key.pem': b.serverKey })
  write('client', { 'ca.pem': b.caCert, 'cert.pem': b.clientCert, 'key.pem': b.clientKey })
  // A certs/client this made just now is closed to the web too
  try { letWebRead(dir) } catch (err) { console.warn(`[docker-keys] ${name}: ${err instanceof Error ? err.message : err}`) }
  await dropInner(name) // made with the old keys
  fs.writeFileSync(path.join(dir, 'daemon.json'), withOwnRegistry(path.join(dir, 'daemon.json')))
  return restart ? sandboxOps.restartSandbox(name) : null
}
