import fs from 'fs'
import { concurrency } from './concurrency'
import { dockerSubnets } from './docker'
import { listSandboxDirs } from './sandboxPaths'
import { allocateSubnet, subnetsInCompose, subnetPool, type SubnetBlock } from './subnetPool'

/**
 * One subnet allocation at a time, from reading the used subnets (and egress-net addresses) until the compose file that
 * takes them names them: a create (sandbox.ts) and the egress migration (egress/migration.ts) alike. The per-name create
 * lock (markCreating) lets two different names through together, and both took the same block.
 */
export const subnetLock = concurrency(1)

/** The first free /28 of SANDBOX_SUBNET_POOL: in no sandbox's compose file and overlapping no Docker network. */
export async function freeSubnet(): Promise<SubnetBlock> {
  const used = listSandboxDirs().flatMap(e => {
    try { return subnetsInCompose(fs.readFileSync(`${e.dir}/docker-compose.yml`, 'utf8')) } catch { return [] }
  })
  used.push(...await dockerSubnets())
  const block = allocateSubnet(subnetPool().pool, used)
  if (!block) throw new Error('No free subnet in SANDBOX_SUBNET_POOL')
  return block
}
