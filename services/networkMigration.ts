import fs from 'fs'
import yaml from 'js-yaml'
import { composeCreate, composeUp } from './compose'
import { getSandboxState } from './docker'
import { FRPS_PORTS } from './frpsApi'
import { roundEntries } from './migrationRound'
import { heldMeanwhile, skipHeld } from './hold'
import { skipNotMadeAgain } from './executor/notMadeAgain'
import { uiHost } from './uiHost'
import { listRuntimes, readRuntime } from './runtimeLoader'
import { rewriteSandboxFile } from './sandboxFs'

/** Each runtime's sandbox image by its kind (the tag's suffix): { dind: 'ghcr.io/…:0.11.0-dind', sysbox: … } */
export function runtimeImages(): Record<string, string> {
  const images: Record<string, string> = {}
  // Also a file written for an earlier release: without it, its sandboxes would be moved to a shipped runtime's image
  for (const r of listRuntimes(undefined, readRuntime)) {
    const image = (r.docker_compose.services as Record<string, { image?: string }> | undefined)?.sandbox?.image
    if (image) images[r.name] = image
  }
  return images
}

/** The image tag's suffix after its version (-sysbox, -dind, -sysbox-vm): the runtime of a sandbox made before p9m.runtime was read here */
export const imageKind = (image: unknown): string | undefined => typeof image === 'string' ? /:\d+(?:\.\d+)*-([a-z][a-z0-9-]*)$/.exec(image)?.[1] : undefined

/** A sandbox service's p9m.runtime label (labels as a map or a KEY=value list), or undefined */
export function runtimeLabelOf(sandbox: { labels?: unknown } | undefined): string | undefined {
  const labels = sandbox?.labels
  const value = Array.isArray(labels)
    ? labels.find((l): l is string => typeof l === 'string' && l.startsWith('p9m.runtime='))?.slice('p9m.runtime='.length)
    : labels && typeof labels === 'object' ? (labels as Record<string, unknown>)['p9m.runtime'] : undefined
  return typeof value === 'string' && value ? value : undefined
}

/** A sandbox made with the removed dind runtime (by its label, or its image tag): no migration touches it */
export const isDindSandbox = (sandbox: { image?: unknown; labels?: unknown } | undefined): boolean =>
  runtimeLabelOf(sandbox) === 'dind' || imageKind(sandbox?.image) === 'dind'

/** The same of a compose file's text */
export function isDindText(text: string): boolean {
  try { return isDindSandbox((yaml.load(text) as { services?: { sandbox?: { image?: unknown; labels?: unknown } } } | null)?.services?.sandbox) } catch { return false }
}

/** The image a sandbox moves to: its runtime's (p9m.runtime), or, without that label or that runtime, the one its tag's suffix names */
export function wantedImage(sandbox: { image?: unknown; labels?: unknown } | undefined, images: Record<string, string>): string | undefined {
  const label = runtimeLabelOf(sandbox)
  if (label && images[label]) return images[label]
  const kind = imageKind(sandbox?.image)
  return kind ? images[kind] : undefined
}

type Service = { image?: unknown; labels?: unknown; environment?: Record<string, unknown>; networks?: unknown; command?: unknown }
type Compose = { services?: Record<string, Service | undefined> }

/** socat's relays (runtimes/*.yaml): frps's vhost and API for Traefik and Purgatorium, Purgatorium's services for the sandbox */
const socatCommand = (name: string) =>
  `-c "trap 'exit 0' TERM; for r in 8080:${name}-frps:${FRPS_PORTS.vhost} 7500:${name}-frps:${FRPS_PORTS.api} 5000:p9m-registry-cache:5000 5001:p9m-registry-cache-ghcr:5000 80:traefik:80 443:traefik:443; do socat TCP-LISTEN:$\${r%%:*},fork,reuseaddr TCP:$\${r#*:} & done; wait"`

const onTraefikNet = (networks: unknown): boolean =>
  Array.isArray(networks) ? networks.includes('traefik-net') : !!networks && typeof networks === 'object' && 'traefik-net' in networks

/**
 * The compose file of a sandbox made before 0.12.23 with the networks the runtimes now have: the sandbox on its own
 * network only, frps on traefik-net under the sandbox's name, socat relaying frps's new ports and, for the sandbox,
 * Purgatorium's services. Null when there is nothing to change (already moved, not a sandbox with frps, or one of the removed dind runtime).
 */
export function withIsolatedNetwork(text: string, name: string, env: { registryHost: string; uiHost: string; images: Record<string, string> }): string | null {
  const doc = yaml.load(text) as Compose | null
  const s = doc?.services
  if (!s?.sandbox || !s.frps || !s.socat || onTraefikNet(s.frps.networks)) return null
  // The dind runtime was removed: there is no image with the new frpc for it, so it stays as it is
  if (isDindSandbox(s.sandbox)) return null
  const nets = s.sandbox.networks
  s.sandbox.networks = Array.isArray(nets) ? nets.filter(n => n !== 'traefik-net')
    : Object.fromEntries(Object.entries((nets ?? {}) as Record<string, unknown>).filter(([k]) => k !== 'traefik-net'))
  if (s.sandbox.environment) s.sandbox.environment.FRP_SERVER_PORT = String(FRPS_PORTS.bind)
  // Its frpc must have the tcp proxies (foxglove 0.11.0): the runtime's image of the same kind (-dind, -sysbox)
  const want = wantedImage(s.sandbox, env.images)
  if (want) s.sandbox.image = want
  s.frps.networks = { default: null, 'traefik-net': { aliases: [name] } }
  s.socat.command = socatCommand(name)
  s.socat.networks = { default: { aliases: ['registry-cache', env.registryHost, env.uiHost] }, 'traefik-net': null }
  return yaml.dump(doc, { lineWidth: -1 })
}

/** frps.toml with frps's own ports out of the apps' way (FRPS_PORTS). */
export function withFrpsPorts(toml: string): string {
  return toml
    .replace(/^bindPort = 7000$/m, `bindPort = ${FRPS_PORTS.bind}`)
    .replace(/^vhostHTTPPort = 8080$/m, `vhostHTTPPort = ${FRPS_PORTS.vhost}`)
    .replace(/^port = 7500$/m, `port = ${FRPS_PORTS.api}`)
}

/**
 * Before 0.12.23 every sandbox container was on traefik-net, so a sandbox reached every other sandbox's published
 * ports directly, past app access. Moves the sandboxes made before to the runtimes' networks (withIsolatedNetwork,
 * frps.toml's ports) and recreates their containers: started if it was running or its last start failed, otherwise
 * left stopped (asleep); a deep-sleeping one only gets its files rewritten. Returns the migrated sandbox names.
 */
export async function migrateIsolatedNetwork(flatDir?: string, env?: { registryHost: string; uiHost: string; images: Record<string, string> }): Promise<string[]> {
  env ??= { registryHost: `registry.${process.env.HOST_DOMAIN ?? 'lvh.me'}`, uiHost: uiHost(), images: runtimeImages() }
  const entries = roundEntries(flatDir)
  const migrated: string[] = []
  for (const { name, dir } of entries) {
    const composePath = `${dir}/docker-compose.yml`, tomlPath = `${dir}/frps.toml`
    let original: string, toml: string
    try { original = fs.readFileSync(composePath, 'utf8'); toml = fs.readFileSync(tomlPath, 'utf8') } catch { continue }
    let next: string | null
    try { next = withIsolatedNetwork(original, name, env) } catch { continue }
    if (next === null) continue
    if (skipHeld('network', name, dir) || skipNotMadeAgain('network', name)) continue
    try {
      fs.writeFileSync(tomlPath, withFrpsPorts(toml))
      rewriteSandboxFile(composePath, next)
      const state = await getSandboxState(name)
      if (state) {
        if (state.status === 'running' || state.error) await composeUp(composePath)
        else await composeCreate(composePath)
      }
      migrated.push(name)
      console.log(`[network] ${name}: on its own network, reached through frps`)
    } catch (err) {
      rewriteSandboxFile(composePath, original) // retried on the next start
      fs.writeFileSync(tomlPath, toml)
      if (!heldMeanwhile('network', name, err)) console.error(`[network] ${name} failed:`, err instanceof Error ? err.message : err)
    }
  }
  return migrated
}
