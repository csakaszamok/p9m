// The containers in a sandbox's own Docker, for the Containers tab: a terminal opens a shell in a running one.
import { tabInTime } from './appContainers'
import type { ContainerRow, Shown } from './innerTypes'
import { hasDocker } from './capabilities'
import { executor } from './executor'
import type { Principal } from './principal'

/** A running sandbox's containers, which the executor asks of its own Docker. */
export async function sandboxContainers(caller: Principal, name: string): Promise<Shown<ContainerRow>> {
  return hasDocker(name) ? executor().call(caller, 'inner.containers', { name }, tabInTime()) : { rows: [] }
}
