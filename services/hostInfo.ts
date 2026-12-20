import { executor, systemCaller } from './executor'
import type { Caller, HostInfo } from './executor/types'

/** Facts of the host, only those asked for. runtime: the one runtimeMissing is about (else the default one) */
export async function hostInfo<K extends keyof HostInfo>(caller: Caller, want: K[], runtime?: string): Promise<Pick<HostInfo, K>> {
  return await executor().call(caller, 'host.info', { want, runtime }) as Pick<HostInfo, K>
}

/** Purgatorium's own container, as far as its addresses go; Docker's 404 when it knows no such container. */
export async function inspectWeb(): Promise<{ NetworkSettings: { Networks: Record<string, { IPAddress: string }> } }> {
  const web = await executor().call(systemCaller('web-start'), 'host.webNetworks', {})
  if ('noContainer' in web) throw Object.assign(new Error('no such container'), { statusCode: 404 })
  return { NetworkSettings: { Networks: Object.fromEntries(Object.entries(web.networks).map(([n, IPAddress]) => [n, { IPAddress }])) } }
}
