import { capabilitiesOf } from './capabilities'
import { declaredContainers, type DeclaredPort } from './declaredPorts'
import type { InnerContainer } from './tcpNames'

/** For the executor's answer about a sandbox's containers: it gives up on the sandbox's Docker itself, in 30 s at most, and this only on the executor */
export const appsInTime = () => ({ signal: AbortSignal.timeout(35_000) })

/**
 * The containers a sandbox's apps are read from: for apps: declared, its declared ports as the containers a labelled
 * app would be (the inner Docker is never asked: it has none); otherwise its inner Docker's containers.
 */
export async function appContainersOf(name: string, d: { ports: () => DeclaredPort[]; inner: () => Promise<InnerContainer[]>; composePath?: string }): Promise<InnerContainer[]> {
  return capabilitiesOf(name, d.composePath ? { composePath: d.composePath } : {}).apps === 'declared' ? declaredContainers(d.ports()) : d.inner()
}
