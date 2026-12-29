import fs from 'node:fs'
import yaml from 'js-yaml'
import { syncFile, syncFolder } from '../../atomicWrite'
import { defaultTemplateName } from '../../defaultTemplate'
import { execRun } from '../../docker'
import { dockerode } from '../../dockerClient'
import { rawNameOf } from '../../naming'
import { memoryForCompose } from '../../resources'
import { withIdentity } from '../../sandboxIdentity'
import { rewriteSandboxFile } from '../../sandboxFs'
import { forgetSandboxDir, POOL_MARKER, sandboxDir } from '../../sandboxPaths'
import { writtenSleep } from '../../sleepSettings'
import { createStepTimer } from '../../stepTimer'
import { loadTemplate } from '../../templateLoader'
import { letWebRead } from '../../webUser'
import { announceStarted } from '../events'
import { claimName } from '../nameOwners'
import type { CreateArgs } from '../ops'
import { makeItTheirs } from '../sandboxOps'
import type { CreatedSandbox } from '../types'
import { claimed, dropPoolSandbox, handing, readMarker, writeMarker, type Marker } from './marker'
import { poolSpec, type PoolSpec } from './spec'

export type { PoolSpec } from './spec'

/**
 * A ready sandbox is given to whoever creates one and asks for nothing of its own. Its marker says `claimed`, on the
 * disk, before anything of an owner's is written into it, and goes once all of that is on the disk: a crash in between
 * leaves one that is nobody's still, and is removed at the next start. Its user is told once the marker's removal is on
 * the disk too: a power cut cannot bring the marker back on one that somebody was given.
 */

/** What the pool's upkeep (keep.ts) tells: the key a ready one has to have. It asks for a refill itself, once no create is under way */
export interface Pool { key: () => Promise<string> }
let pool: Pool | null = null
/** null: it is off, and every create goes on as if there were none */
export function connectPool(p: Pool | null): void { pool = p }

/** Oldest first */
let ready: string[] = []
export const readyNow = (): readonly string[] => [...ready]
export function addReady(name: string): void {
  const dir = sandboxDir(name)
  if (ready.includes(name) || claimed.has(name) || !dir || readMarker(dir)?.state !== 'ready') return
  ready.push(name)
}
/** Before it is stopped or removed: not given any more */
export function takeOut(name: string): void { ready = ready.filter(n => n !== name) }

const messageOf = (err: unknown): string => err instanceof Error ? err.message : String(err)

/** What a create must be to take a ready one; the text says why not, for the log */
export function whyNotReady(a: Omit<CreateArgs, 'ownerKeys'>, made: PoolSpec): string | null {
  if (a.rawName !== undefined) return 'it has a name'
  if (a.restoreJob !== undefined) return 'it is a restore'
  if (a.runtime !== undefined && a.runtime !== made.runtime) return `the runtime ${a.runtime}`
  const template = a.template ?? defaultTemplateName()
  if (template !== made.template) return `the template ${template}`
  if (a.innerStack) return 'a starter stack'
  if (a.mounts?.length) return 'a host folder'
  if (a.disk !== undefined) return 'a disk limit of its own'
  if (a.limits && a.limits.cpus !== made.limits.cpus) return `${a.limits.cpus} cpus`
  if (a.limits && memoryForCompose(a.limits.memory) !== memoryForCompose(made.limits.memory)) return `${memoryForCompose(a.limits.memory)} of memory`
  const times = writtenSleep(loadTemplate(template), a.owner, a)
  if (times.idleTimeout !== made.idleTimeout) return `idle_timeout ${times.idleTimeout}`
  if (times.deepSleepAfter !== made.deepSleepAfter) return `deep_sleep_after ${times.deepSleepAfter}`
  return null
}

interface Taken { name: string; raw: string; dir: string; key: string; undoClaim: () => void }

/** In the background: whoever asked gets another one meanwhile. What fails is kept in its marker for the next round */
function drop(t: Taken | string): void {
  const name = typeof t === 'string' ? t : t.name
  handing.delete(name)
  if (typeof t !== 'string') t.undoClaim()
  void dropPoolSandbox(name).catch(err => console.error(`[pool] ${name}: not all of it could be removed:`, messageOf(err)))
}

/** Without an await from the look at the list to the marker on the disk: no other create, nor the round, gets the same one */
function take(owner: string): Taken | null {
  for (const name of [...ready]) {
    const dir = sandboxDir(name), raw = rawNameOf(name), m = dir ? readMarker(dir) : null
    if (!dir || raw === null || m?.state !== 'ready' || claimed.has(name)) { takeOut(name); continue }
    let undoClaim: () => void
    try { undoClaim = claimName(raw, owner) } catch (err) {
      // Somebody's for good: a hand-out was cut short right after it had the name. Nobody else could ever get it
      if ((err as { code?: unknown }).code === 'NAME_OWNED') {
        console.warn(`[pool] ${name} is not given but removed: ${messageOf(err)}`)
        takeOut(name); drop(name)
        continue
      }
      console.error(`[pool] ${name} stays, its name could not be claimed:`, messageOf(err))
      continue
    }
    takeOut(name)
    claimed.add(name)
    handing.add(name)
    const t: Taken = { name, raw, dir, key: m.key, undoClaim }
    try { writeMarker(dir, { ...m, state: 'claimed' }) } catch (err) {
      console.error(`[pool] ${name} could not be claimed:`, messageOf(err))
      drop(t)
      continue
    }
    return t
  }
  return null
}

/** Null when it can be given: made as one would be made now, and every container its file names runs */
async function whyNotGood({ name, dir, key }: Taken, now: string): Promise<string | null> {
  const list = await dockerode().listContainers({ all: true, filters: { label: [`com.docker.compose.project=${name}`] } })
  if (now !== key) return 'another one would be made now'
  const file = yaml.load(fs.readFileSync(`${dir}/docker-compose.yml`, 'utf8')) as { services: Record<string, unknown> }
  const running = new Set(list.filter(c => c.State === 'running').map(c => c.Labels['com.docker.compose.service']))
  const down = Object.keys(file.services).filter(s => !running.has(s))
  return down.length ? `not running: ${down.join(', ')}` : null
}

/** Not in every sandbox: without extra keys, SSH, or a Docker */
const textIfAny = (file: string): string => { try { return fs.readFileSync(file, 'utf8') } catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw err } }
const WRITTEN = ['ssh-extra-keys', 'ssh-key', 'ssh-key.pub', 'authorized_keys', 'registry.hash', 'incarnation', 'extras.json', 'docker-compose.yml']

/** The marker's removal may not be on the disk: it is put back, so that this one can be dropped and another one given */
function takeBack(t: Taken, marker: Marker, owner: string): void {
  // Its own sync may fail as well: what counts is that the marker is there
  try { writeMarker(t.dir, marker) } catch (err) { console.error(`[pool] ${t.name}: its marker was not put back whole:`, messageOf(err)) }
  if (readMarker(t.dir)) return
  // Without one it is not the pool's to remove, and its name stays its owner's
  t.undoClaim = () => {}
  console.error(`[pool] ${t.name} is its owner's (${owner}), who was given another one and not told of it: the disk of opt/sandboxes takes no writes`)
}

/**
 * Each on a kernel of its own, which keeps what it read of a file: a VM's for up to a second. gVisor's is not measured
 * yet and counts as one, which is only slower
 */
const OWN_KERNEL: readonly string[] = ['kata', 'qemu', 'gvisor']
const KEYS_IN_IT = '/etc/instance/authorized_keys'
const LOOK_EVERY = 200, SEEN_WITHIN = 3000
/**
 * Until the sandbox itself shows the keys just written: a login before that is refused, and a few refused ones shut
 * everybody out for a while. Null where a file is the host's own (sysbox, sysbox-vm).
 */
export function keysSeen(name: string, runtime: string, text: string): Promise<void> | null {
  if (!OWN_KERNEL.includes(runtime)) return null
  return (async () => {
    for (const end = Date.now() + SEEN_WITHIN; ;) {
      let why = 'it still shows the keys of before'
      try {
        const r = await execRun(name, ['cat', KEYS_IN_IT], { timeoutMs: Math.max(1, end - Date.now()) })
        if (r.code === 0 && r.stdout === text) return
        if (r.code !== 0) why = r.stderr.trim().slice(0, 200) || `cat ended with ${r.code}`
      } catch (err) { why = messageOf(err) }
      if (Date.now() + LOOK_EVERY >= end) throw new Error(`the sandbox does not have the owner's keys after ${SEEN_WITHIN / 1000} s: ${why}`)
      await new Promise(resolve => setTimeout(resolve, LOOK_EVERY))
    }
  })()
}

async function giveThis(t: Taken, a: Omit<CreateArgs, 'ownerKeys'>, ownerKeys: string[], now: string, runtime: string): Promise<CreatedSandbox> {
  const { name, raw, dir } = t, timer = createStepTimer(), compose = `${dir}/docker-compose.yml`
  const why = await whyNotGood(t, now)
  if (why) throw new Error(why)
  timer.lap('look')
  const theirs = await makeItTheirs(dir, { name, ownerKeys, sshKeys: a.sshKeys })
  fs.writeFileSync(`${dir}/extras.json`, '{}')
  rewriteSandboxFile(compose, withIdentity(fs.readFileSync(compose, 'utf8'), { owner: a.owner, createdAt: new Date().toISOString() }))
  try { letWebRead(dir) } catch (err) { console.warn(`[create] ${name}: ${messageOf(err)}`) }
  const pem = (f: string) => textIfAny(`${dir}/certs/client/${f}.pem`)
  const made: Omit<CreatedSandbox, 'run'> = {
    name, docker_host: '', ca_cert: pem('ca'), client_cert: pem('cert'), client_key: pem('key'),
    registry_url: `registry.${process.env.HOST_DOMAIN ?? 'lvh.me'}`, registry_username: raw, registry_password: theirs.registryPassword,
    extras: {}, ...(theirs.sshPrivateKey ? { ssh_private_key: theirs.sshPrivateKey } : {}), expected: [], tunnel: false,
  }
  timer.lap('its owner')
  const seen = keysSeen(name, runtime, textIfAny(`${dir}/authorized_keys`))
  if (seen) { await seen; timer.lap('it sees the keys') }
  for (const f of WRITTEN) if (fs.existsSync(`${dir}/${f}`)) syncFile(`${dir}/${f}`)
  syncFolder(dir)
  // Still this one's: nothing else may have changed the marker meanwhile
  const marker = readMarker(dir)
  if (marker?.state !== 'claimed') throw new Error('its marker does not say claimed any more')
  // The commit, on the disk before anybody is told. From here on it is somebody's, whole, and nothing takes it back
  fs.unlinkSync(`${dir}/${POOL_MARKER}`)
  try { syncFolder(dir) } catch (err) { takeBack(t, marker, a.owner); throw err }
  handing.delete(name)
  forgetSandboxDir(name)
  timer.lap('disk')
  console.log(`[create] ${name} given in ${timer.summary()}`)
  return { ...made, run: announceStarted(name, dir) ?? { incarnation: theirs.incarnation, revision: '' } }
}

/** given, or why the ordinary create goes on (null: the pool is off, and nothing is said) */
export async function tryReady(a: Omit<CreateArgs, 'ownerKeys'>, ownerKeys: string[]): Promise<{ given: CreatedSandbox } | { why: string | null }> {
  const p = pool
  if (!p) return { why: null }
  let runtime: string, now: string
  try {
    const spec = await poolSpec(), why = whyNotReady(a, spec)
    if (why) return { why }
    runtime = spec.runtime
    if (!ready.length) return { why: 'none is ready' }
    // Before one is taken: what goes wrong here is no fault of a ready one
    now = await p.key()
  } catch (err) { return { why: messageOf(err) } }
  for (let t: Taken | null; (t = take(a.owner));) {
    try { return { given: await giveThis(t, a, ownerKeys, now, runtime) } } catch (err) {
      console.warn(`[pool] ${t.name} is not given but removed: ${messageOf(err)}`)
      drop(t)
    }
  }
  return { why: 'none is ready' }
}

/** null: none could be given; the ordinary create goes on */
export async function giveReady(a: CreateArgs, ownerKeys: string[]): Promise<CreatedSandbox | null> {
  const r = await tryReady(a, ownerKeys)
  return 'given' in r ? r.given : null
}
