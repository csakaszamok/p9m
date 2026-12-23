// The volumes of the apps in a sandbox's own Docker, for the Files tab: their files are in the sandbox container,
// under docker_data (/var/lib/docker/volumes/<name>/_data), so the Files routes reach them like /root.
import { tabInTime } from './appContainers'
import { hasDocker } from './capabilities'
import { executor } from './executor'
import type { VolumeRow, Shown } from './innerTypes'
import type { Principal } from './principal'

/** A running sandbox's volumes, which the executor asks of its own Docker. */
export async function sandboxVolumes(caller: Principal, name: string): Promise<Shown<VolumeRow>> {
  return hasDocker(name) ? executor().call(caller, 'inner.volumes', { name }, tabInTime()) : { rows: [] }
}
