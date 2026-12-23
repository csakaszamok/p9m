import path from 'node:path'
import { composeConfig } from '../compose'
import { asked } from '../composeBodies'
import { dockerSocketPath } from '../dockerClient'
import { dockerHost } from '../dockerFilter/p9mHost'
import { checkCreate, checkNetworkCreate, checkVolumeCreate, mayCreateAs, type Host } from '../dockerFilter/p9mRules'
import { isObj, PROJECT, Refused, type Labels, type Obj } from '../dockerFilter/refused'
import { sandboxesDir } from '../sandboxPaths'

/**
 * Before a sandbox's containers are taken down for good: what docker-filter would say of those its file asks for. By the
 * filter's own rules, asked here of the same Docker and the same settings (docker-compose.yml gives both services them),
 * since afterwards a refusal leaves a sandbox with no containers at all.
 */

/** What the filter knows of the host, asked by the executor. One for a whole round: it remembers what stays the same */
export const filterHost = (): Host => dockerHost({ upstream: dockerSocketPath(), env: process.env, sandboxesMount: sandboxesDir() })

/** Throws, in words for the sandbox's owner and the admin, when one of its containers, networks or volumes could not be made. */
export async function assertWouldBeMade(name: string, dir: string, text: string, host: Host): Promise<void> {
  const config = await composeConfig(text, dir)
  if (isObj(config) && config.name !== name) throw new Error(`its docker-compose.yml names another project (name: ${String(config.name)}): take that line out`)
  const want = asked(config, name, dir)
  const networks = new Set(want.networks.map(n => n.Name)), volumes = new Map(want.volumes.map(v => [v.Name, v]))
  const own = { [PROJECT]: name }
  const after: Host = {
    ...host,
    // Its containers are gone by then: an image is not taken for theirs any more
    projectImages: async () => [],
    // docker-filter makes its own volumes right when the first container asks for them
    ownVolumeProblem: async () => null,
    // The base and the upper folders are made before the start, if they are not there (ensurePinnedBase)
    sandboxPath: (p, sandboxes) => host.sandboxPath(p, sandboxes),
    network: async n => (networks.has(n) ? { id: n, name: n, labels: own } : host.network(n)),
    volume: async n => {
      const made = volumes.get(n), options = made && isObj(made.DriverOpts) && Object.keys(made.DriverOpts).length ? made.DriverOpts : null
      // One with other options than the file's is made anew (dropOldOverlays)
      return options ? { labels: own, options } : await host.volume(n) ?? (made ? { labels: own } : null)
    },
  }
  const judged = async (what: string, work: () => Promise<unknown>): Promise<void> => {
    try { await work() } catch (err) {
      throw err instanceof Refused ? new Error(`docker-filter would not let its ${what} be made again: ${err.rule} (${err.field})`) : err
    }
  }
  for (const n of want.networks) await judged(`network ${String(n.Name)}`, () => checkNetworkCreate(n, after))
  for (const v of want.volumes) if ((v.DriverOpts && Object.keys(v.DriverOpts as Obj).length) || !await host.volume(String(v.Name))) await judged(`volume ${String(v.Name)}`, () => checkVolumeCreate(v, after))
  for (const { service, name: container, body } of want.containers) await judged(`container ${service}`, async () => {
    if (!mayCreateAs(body.Labels as Labels, [container])) throw new Refused("a container has its sandbox's name and its service's", `container_name ${path.basename(container)}`)
    await checkCreate(body, after)
  })
}

/** The rule a call of docker-filter's was refused by, in what compose says of it; null: it was something else */
export const refusedBy = (message: string): string | null => /refused: (\S+ \(rule: .*\))/.exec(message)?.[1] ?? null
