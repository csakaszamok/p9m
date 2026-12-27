/**
 * The volumes a sandbox's files and the admin's host folders are mounted from, as subpaths. Docker looks a subpath up
 * inside its volume at every start, so a folder swapped for a link that leads out is not followed. That holds only while
 * nobody but docker-filter says which folder of the host a volume is: it makes them, at its start before it listens and
 * again when a create needs one, and lets the executor neither make nor remove one (p9mRules.ts).
 *
 * To make one anew it has to be removed first. Only a volume that is a bind of a host folder ever is: Docker unmounts
 * the folder and removes its own empty mount point. Any other of that name may hold files of its own, and is left alone.
 *
 * Only Node's standard library: this runs in the docker-filter container, beside the Docker socket.
 */
import { drivePath, hostPath } from './ownFolders'
import type { DockerAnswer } from './p9mHost'
import { isObj } from './refused'
import { hostRootVolume, isOwnVolume, sandboxesVolume } from './volumeNames'

export { hostRootVolume, isOwnVolume, sandboxesVolume }

export type DockerCall = (method: 'GET' | 'POST' | 'DELETE', url: string, body?: unknown) => Promise<DockerAnswer>
export interface OwnVolume { name: string; options: { type: 'none'; o: 'bind,slave' | 'rbind,rslave'; device: string } }

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err))

const DRIVE = /^([a-z]):[\\/]/i
/** Its other names, /c/x among them. A Linux host may have such folders of its own */
const DRIVE_TOO = /^\/(?:run\/desktop\/mnt\/host\/|mnt\/host\/|host_mnt\/)?([a-z])(?=\/|$)/i

/**
 * A folder on a Windows drive as Docker Desktop's VM has it: Docker Desktop puts that path in the place of C:/ by itself
 * only where o is just "bind", and with any other the mount finds no such folder. windows: this is Docker Desktop there
 */
const deviceOf = (p: string, windows: boolean) => (DRIVE.test(p) ? p.replace(/\\/g, '/').replace(DRIVE, (_, d: string) => `/run/desktop/mnt/host/${d.toLowerCase()}/`)
  : windows ? p.replace(DRIVE_TOO, (_, d: string) => `/run/desktop/mnt/host/${d.toLowerCase()}`) : p)

/** Whether where it is mounted from depends on what Docker this is */
export const asksForWindows = (p: string | null): boolean => p !== null && deviceOf(p, true) !== deviceOf(p, false)
/** GET /info's answer. Docker Desktop for Windows runs in WSL (services/qemuHost.ts reads it so too). Throws when Docker does not say */
export function isDesktopWindows({ status, body }: DockerAnswer): boolean {
  if (status !== 200 || !isObj(body) || typeof body.OperatingSystem !== 'string') throw new Error('Docker does not tell what it runs on')
  return body.OperatingSystem === 'Docker Desktop' && /WSL2/i.test(String(body.KernelVersion))
}

/**
 * sandboxes: the host's opt/sandboxes; null: it cannot be told, no volume. A root with rbind: with bind a disk mounted
 * below it would be missing. Both as slaves of the host's own mount: systemd shares every mount, and Docker's unmount,
 * when the last container ends, would take a disk below the folder away from the host itself. `slave`, not `rslave`,
 * with bind: that one says "recursive" by the same flag, and would make it an rbind. windows: Docker Desktop there
 */
export function ownVolumesOf(o: { stack: string; sandboxes: string | null; roots: string[]; windows?: boolean }): OwnVolume[] {
  const windows = o.windows === true
  const out: OwnVolume[] = o.sandboxes ? [{ name: sandboxesVolume(o.stack), options: { type: 'none', o: 'bind,slave', device: deviceOf(o.sandboxes, windows) } }] : []
  for (const raw of o.roots) {
    const root = hostPath(raw)
    const name = root && hostRootVolume(o.stack, root)
    if (root && name && !out.some(v => v.name === name)) out.push({ name, options: { type: 'none', o: 'rbind,rslave', device: deviceOf(root, windows) } })
  }
  return out
}

/** One folder under two names: on Docker Desktop C:/x, /c/x and /run/desktop/mnt/host/c/x are the same */
export function sameDevice(a: string, b: string, desktop: boolean): boolean {
  const [p, q] = [hostPath(a), hostPath(b)]
  if (!p || !q) return a === b
  return p === q || (desktop && drivePath(p) === drivePath(q))
}

interface Found { driver: unknown; options: Record<string, unknown> }
const foundIn = (body: unknown): Found | null =>
  (isObj(body) ? { driver: body.Driver, options: isObj(body.Options) ? body.Options : {} } : null)

/** Removing it deletes no file: a folder of the host, bound */
function isBind(v: Found): boolean {
  const { type, o, device } = v.options
  return v.driver === 'local' && type === 'none' && typeof o === 'string' && o.split(',').some(w => w === 'bind' || w === 'rbind') && typeof device === 'string' && hostPath(device) !== null
}

async function isRight(v: Found, want: OwnVolume, call: DockerCall): Promise<boolean> {
  const { type, o, device, ...more } = v.options
  if (v.driver !== 'local' || type !== want.options.type || o !== want.options.o || Object.keys(more).length || typeof device !== 'string') return false
  // Made by 0.26: it cannot be mounted (deviceOf)
  if (DRIVE.test(device)) return false
  if (sameDevice(device, want.options.device, false)) return true
  if (!sameDevice(device, want.options.device, true)) return false
  const info = await call('GET', '/info')
  if (info.status !== 200 || !isObj(info.body)) throw new Error(`Docker answered ${info.status} about itself`)
  return info.body.OperatingSystem === 'Docker Desktop'
}

/** By a container, a stopped one too: Docker mounts it again when that starts */
async function isUsed(name: string, call: DockerCall): Promise<boolean> {
  const answer = await call('GET', `/containers/json?all=1&filters=${encodeURIComponent(JSON.stringify({ volume: [name] }))}`)
  if (answer.status !== 200 || !Array.isArray(answer.body)) throw new Error(`Docker answered ${answer.status} about who uses it`)
  // Docker's filter also takes a mount's path in the container
  return answer.body.some(c => isObj(c) && Array.isArray(c.Mounts) && c.Mounts.some(m => isObj(m) && m.Type === 'volume' && m.Name === name))
}

/** Removes a bind nobody uses; false: it is used, which Docker itself also says of one taken since the look */
async function remove(name: string, call: DockerCall): Promise<boolean> {
  if (await isUsed(name, call)) return false
  const answer = await call('DELETE', `/volumes/${name}`)
  if (answer.status === 409) return false
  if (answer.status !== 204 && answer.status !== 404) throw new Error(`Docker answered ${answer.status} to its removal`)
  return true
}

async function ensure(want: OwnVolume, call: DockerCall): Promise<string | null> {
  const { name, options } = want
  const elsewhere = (v: Found) => {
    const here = `volume points elsewhere: ${name} is `
    if (!isBind(v)) return `${here}no folder of the host but a volume that may have files of its own, not ${options.device}; if nobody needs them: docker volume rm ${name}`
    return `${here}${String(v.options.device)} (${String(v.options.o)}), not ${options.device} (${options.o}), and containers use it`
  }
  const answer = await call('GET', `/volumes/${name}`)
  if (answer.status !== 200 && answer.status !== 404) throw new Error(`Docker answered ${answer.status} about it`)
  if (answer.status === 200) {
    const there = foundIn(answer.body)
    if (!there) throw new Error('Docker gave no details of it')
    if (await isRight(there, want, call)) {
      // One bound from /c/x, which Docker Desktop's VM may not have: made anew, but not taken from those that use it
      const now = String(there.options.device)
      if (!/^\/[a-z](\/|$)/i.test(now) || deviceOf(now, true) !== options.device || !await remove(name, call)) return null
    } else if (!isBind(there) || !await remove(name, call)) return elsewhere(there)
  }
  const made = await call('POST', '/volumes/create', { Name: name, Driver: 'local', DriverOpts: options })
  const now = made.status === 201 ? foundIn(made.body) : null
  if (!now) throw new Error(`Docker answered ${made.status} to its making`)
  // Docker gives back one of that name made meanwhile as it is, without a word
  return await isRight(now, want, call) ? null : elsewhere(now)
}

/** Makes it when it is missing, makes it anew when it points elsewhere and is unused. The answer: the problem, or null */
const ensureOne = (v: OwnVolume, call: DockerCall): Promise<string | null> =>
  ensure(v, call).catch((err: unknown) => `volume ${v.name} could not be checked or made: ${messageOf(err)}`)

/** The same for each; a problem is an answer per volume */
export async function ensureOwnVolumes(want: OwnVolume[], call: DockerCall, one: typeof ensureOne = ensureOne): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>()
  for (const v of want) out.set(v.name, await one(v, call))
  return out
}

/** Removes the volumes of roots HOST_MOUNT_ROOTS no longer has, once nobody uses them; one that fails does not hold up the others */
export async function dropOldRoots(stack: string, want: OwnVolume[], call: DockerCall): Promise<{ removed: string[]; failed: [name: string, why: string][] }> {
  const answer = await call('GET', `/volumes?filters=${encodeURIComponent(JSON.stringify({ name: [`${stack}_host_`] }))}`)
  if (answer.status !== 200 || !isObj(answer.body)) throw new Error(`Docker answered ${answer.status} about the volumes`)
  const removed: string[] = [], failed: [string, string][] = []
  for (const v of Array.isArray(answer.body.Volumes) ? answer.body.Volumes.filter(isObj) : []) {
    const name = v.Name
    if (typeof name !== 'string' || !isOwnVolume(name, stack) || name === sandboxesVolume(stack) || want.some(w => w.name === name)) continue
    try {
      if (isBind(foundIn(v)!) && await remove(name, call)) removed.push(name)
    } catch (err) { failed.push([name, messageOf(err)]) }
  }
  return { removed, failed }
}

/** The filter's volumes over its life. `want` throws when Docker does not say whose stack this is */
export function ownVolumeKeeper(o: { stack: () => Promise<string>; want: () => Promise<OwnVolume[]>; call: DockerCall }) {
  // One look at a volume at a time: two would remove and make it side by side
  const looking = new Map<string, Promise<string | null>>()
  const look: typeof ensureOne = (v, call) => {
    const now = looking.get(v.name) ?? ensureOne(v, call).finally(() => { looking.delete(v.name) })
    looking.set(v.name, now)
    return now
  }
  const notMade = (stack: string) => `volume ${sandboxesVolume(stack)} is not made: docker-filter cannot tell the host's path of opt/sandboxes; set HOST_SANDBOXES_DIR in .env`

  return {
    /** At the filter's start */
    async make(log: (line: string) => void): Promise<void> {
      const stack = await o.stack()
      const found = await ensureOwnVolumes(await o.want(), o.call, look)
      if (!found.has(sandboxesVolume(stack))) log(`WARNING: ${notMade(stack)}`)
      for (const [name, problem] of found) if (problem) log(`WARNING: ${name}: ${problem}`)
      const old = await dropOldRoots(stack, await o.want(), o.call).catch((err: unknown) => {
        log(`WARNING: the volumes of folders no longer in HOST_MOUNT_ROOTS were not looked for: ${messageOf(err)}`)
        return { removed: [], failed: [] }
      })
      for (const [name, why] of old.failed) log(`WARNING: ${name}: its folder is no longer in HOST_MOUNT_ROOTS, or is inside another one there, and the volume could not be removed: ${why}`)
      for (const name of old.removed) log(`removed ${name}: its folder is no longer in HOST_MOUNT_ROOTS, or is inside another one there (the folder itself is untouched)`)
    },
    /** A look at this one: why a container may not have it now; null: it is as it should be */
    async problem(name: string): Promise<string | null> {
      const wanted = (await o.want()).find(v => v.name === name)
      if (wanted) return look(wanted, o.call)
      const stack = await o.stack()
      return name === sandboxesVolume(stack) ? notMade(stack) : 'volume of a folder that is not in HOST_MOUNT_ROOTS'
    },
  }
}
