import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { dockerode } from '../../dockerClient'
import { ENVOY_FILE } from '../../egress/envoyFile'
import { egressNet, egressPendingWhy, egressStatusSettled } from '../../egress/gateways'
import { newState, policyWith, rangesStore } from '../../egress/ranges'
import { sandboxName } from '../../naming'
import { loadRuntime, runtimesDir } from '../../runtimeLoader'
import { NOBODY } from '../../sandboxIdentity'
import { POOL_DIR } from '../../sandboxPaths'
import { allocateSubnet } from '../../subnetPool'
import { templatesDir } from '../../templateLoader'
import { p9mVersion } from '../../version'
import { envoyText } from '../egressFiles'
import { stackOfFiles } from '../ownFolders'
import { applyVars, composeVars, configFiles, gatedDoc, newComposeDoc } from '../sandboxOps'
import { systemDirsOf } from '../systemBase'
import { poolSpec } from './spec'

/**
 * What a ready sandbox was made from, as one short text: one whose key is not today's is not what a create would make
 * now, and is made anew. From the content itself, so nothing has to be thought of when a setting is added: every file a
 * create would write, by the same functions, with stand-ins for what differs between any two sandboxes.
 */
export interface KeyParts { rest: string; images: Record<string, string | null> }

const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const RAW = 'pool00', IP = '10.0.0.1'

/** null: the image is not on this host yet, the first create pulls it */
async function imageId(ref: string): Promise<string | null> {
  try { return (await dockerode().getImage(ref).inspect()).Id } catch (err) {
    if ((err as { statusCode?: number }).statusCode === 404) return null
    throw err
  }
}

function filesBelow(dir: string): Record<string, string> {
  return Object.fromEntries((fs.readdirSync(dir, { recursive: true, withFileTypes: true })).filter(e => e.isFile())
    .map(e => path.join(e.parentPath, e.name)).sort().map(f => [path.relative(dir, f), sha(fs.readFileSync(f))]))
}

export async function keyParts(): Promise<KeyParts> {
  const spec = await poolSpec(), runtime = loadRuntime(spec.runtime), name = sandboxName(RAW), stack = await stackOfFiles()
  const status = runtime.egress ? await egressStatusSettled() : 'off'
  if (status === 'pending') throw new Error(egressPendingWhy())
  const network = status === 'active' ? runtime.egress!.network : null
  const system = systemDirsOf(JSON.stringify(runtime.docker_compose)).length > 0
  const tokens = { frpToken: 'token', frpsApiPassword: 'password' }, own = `${POOL_DIR}/${name}`
  const vars = {
    ...composeVars({ name, rawName: RAW, runtime: runtime.name, template: spec.template, createdAt: '', stack, own, owner: NOBODY, ...tokens, limits: spec.limits, sleep: spec, system: system ? { system_base: '/base', system_dir: '/system' } : null }),
    ...allocateSubnet('10.0.0.0/28', [])!,
  }
  let doc = await newComposeDoc(runtime, system, stack)
  if (network) doc = gatedDoc(doc, name, { network, block: allocateSubnet('10.0.0.0/28', [])!, egressIp: IP, via: egressNet().via, own }, stack)
  const refs = Object.values(doc.services as Record<string, { image?: unknown } | null>).flatMap(s => typeof s?.image === 'string' ? [s.image] : [])
  const images = Object.fromEntries(await Promise.all([...new Set(refs)].sort().map(async ref => [ref, await imageId(ref)] as const)))
  const rest = JSON.stringify({
    spec, compose: applyVars(doc, vars), files: configFiles(runtime, network !== null, tokens),
    // The rules are not all in Envoy's file
    egress: network ? { state: newState(), [ENVOY_FILE]: envoyText(policyWith(newState(), rangesStore.get())) } : null,
    template: filesBelow(path.join(templatesDir(), spec.template)),
    runtime: sha(fs.readFileSync(path.join(runtimesDir(), `${spec.runtime}.yaml`))),
    // In its certificates
    host: process.env.HOST_ADDRESS ?? '127.0.0.1',
    // A create checks what its file mounts from these (hostFolders.ts): with others it is checked, and made, anew
    roots: process.env.HOST_MOUNT_ROOTS ?? '',
    version: p9mVersion(),
  })
  return { rest: sha(rest), images }
}

export const keyOf = (p: KeyParts): string => sha(JSON.stringify([p.rest, p.images])).slice(0, 16)
export const poolKey = async (): Promise<string> => keyOf(await keyParts())
