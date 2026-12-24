import { dockerode } from '../dockerClient'
import { HOLDER, HOLDS, holderIsOf } from '../dockerFilter/systemVolumes'

/** A holder (dockerFilter/systemVolumes.ts) as Docker lists it: the container that keeps a sandbox's system folders */
export interface HolderSeen { id: string; project: string; volumes: unknown[]; createdMs: number }

/** Those of this Purgatorium: another one on this Docker has holders too. Throws when Docker does not say */
export async function holdersOf(stack: string): Promise<HolderSeen[]> {
  return (await dockerode().listContainers({ all: true, filters: { label: [`p9m.helper=${HOLDER}`] } }))
    .map(c => ({ id: c.Id, project: c.Labels[HOLDS] ?? '', volumes: c.Mounts.map(m => m.Name), createdMs: c.Created * 1000 }))
    .filter(h => h.project && holderIsOf(stack, h.volumes))
}
