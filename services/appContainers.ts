import { capabilitiesOf } from './capabilities'
import { declaredContainers, type DeclaredPort } from './declaredPorts'
import type { InnerContainer } from './tcpNames'

/**
 * The containers a sandbox's apps are read from: for apps: declared, its declared ports as the containers a labelled
 * app would be (the inner Docker is never asked: it has none); otherwise its inner Docker's containers.
 */
export async function appContainersOf(name: string, d: { ports: () => DeclaredPort[]; inner: () => Promise<InnerContainer[]>; composePath?: string }): Promise<InnerContainer[]> {
  return capabilitiesOf(name, d.composePath ? { composePath: d.composePath } : {}).apps === 'declared' ? declaredContainers(d.ports()) : d.inner()
}
