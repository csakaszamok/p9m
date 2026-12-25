import fs from 'fs'
import path from 'path'
import yaml from 'js-yaml'
import { composeCreate, composeUp } from './compose'
import { dockerRuntimes, getSandboxState } from './docker'
import { roundEntries } from './migrationRound'
import { heldMeanwhile, skipHeld } from './hold'
import { skipNotMoved } from './executor/notMadeAgain'
import { runtimeImages, imageKind, runtimeLabelOf, wantedImage } from './networkMigration'
import { DOCKER_LOGS } from './executor/sandboxOps'
import { kataNewEnough, kataVersion, MIN_KATA } from './kataVersion'
import { gvisorNewEnough, gvisorText, gvisorVersion, MIN_GVISOR } from './gvisorVersion'
import { keepLastPrune, sleepPruneOf } from './sleepPrune'
import { MIN_SYSBOX, sysboxNewEnough, sysboxVersion, versionText } from './sysboxVersion'
import { ociRuntimeOf } from './defaultRuntime'
import { listRuntimes, readRuntime } from './runtimeLoader'
import { rewriteSandboxFile } from './sandboxFs'

type Compose = { services?: Record<string, { image?: unknown; labels?: unknown; stop_grace_period?: unknown; environment?: unknown; sysctls?: unknown } | undefined> }

/** foxglove's version from an image tag (`…/foxglove:0.11.0-sysbox` → [0, 11, 0]); null for any other image. */
export function foxgloveVersion(image: unknown): number[] | null {
  const m = typeof image === 'string' ? /\/foxglove:(\d+)\.(\d+)\.(\d+)-[a-z][a-z0-9-]*$/.exec(image) : null
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}
/** Below 0: a is older than b. */
export const older = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]

/**
 * A sandbox's compose file with the runtime's sandbox image of the same kind (-dind, -sysbox) when its own foxglove is
 * older; null when there is nothing to change (current, newer, or not a foxglove image: left as it is).
 */
export function withCurrentImage(text: string, images: Record<string, string>): string | null {
  const doc = yaml.load(text) as Compose | null
  const sandbox = doc?.services?.sandbox
  const have = foxgloveVersion(sandbox?.image)
  const want = wantedImage(sandbox, images)
  const wantVersion = foxgloveVersion(want)
  if (!sandbox || !have || !want || !wantVersion || older(have, wantVersion) >= 0) return null
  sandbox.image = want
  return yaml.dump(doc, { lineWidth: -1 })
}

/** The stop grace period each runtime's compose gives the sandbox container (runtimes/*.yaml): time for the inner Docker to clean itself (up to 95 s), then to stop its containers (up to 60 s). */
export const STOP_GRACE: Record<string, string> = { sysbox: '3m', kata: '3m', dind: '2m', qemu: '4m', 'sysbox-vm': '2m', gvisor: '3m' }

/** Seconds in a compose duration (`40s`, `2m`, `1m30s`, `1h`); null when it is none (a number, `1.5m`, empty, ...). */
export function durationSeconds(value: unknown): number | null {
  const m = typeof value === 'string' ? /^(?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+)s)?$/.exec(value.trim()) : null
  if (!m || !(m[1] || m[2] || m[3])) return null
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0)
}

/**
 * A sandbox's compose file with what its inner Docker needs to clean itself when the sandbox stops: the sandbox
 * service's stop_grace_period at its runtime's value (kept when longer; an unreadable one is replaced) and
 * SLEEP_PRUNE set to `setting`. The runtime is the image tag's suffix (-sysbox, -kata, -dind, -qemu); an image of
 * another kind keeps its grace period. The text unchanged when both are already right (or there is no sandbox service).
 */
export function withSleepPrune(text: string, setting: 'on' | 'off'): string {
  const doc = yaml.load(text) as Compose | null
  const sandbox = doc?.services?.sandbox
  if (!sandbox) return text
  let changed = false
  // Its runtime's (a runtime not listed: 2m), or, made before p9m.runtime was read here, its tag suffix's
  const label = runtimeLabelOf(sandbox)
  const kind = imageKind(sandbox.image)
  const grace = label ? STOP_GRACE[label] ?? '2m' : kind ? STOP_GRACE[kind] : undefined
  if (grace) {
    const have = durationSeconds(sandbox.stop_grace_period)
    if (have === null || have < durationSeconds(grace)!) { sandbox.stop_grace_period = grace; changed = true }
  }
  const env = sandbox.environment
  if (Array.isArray(env)) {
    const i = env.findIndex(e => typeof e === 'string' && e.startsWith('SLEEP_PRUNE='))
    if (i < 0) { env.push(`SLEEP_PRUNE=${setting}`); changed = true }
    else if (env[i] !== `SLEEP_PRUNE=${setting}`) { env[i] = `SLEEP_PRUNE=${setting}`; changed = true }
  } else {
    const map = (env && typeof env === 'object' ? env : {}) as Record<string, unknown>
    if (map.SLEEP_PRUNE !== setting) { map.SLEEP_PRUNE = setting; sandbox.environment = map; changed = true }
  }
  return changed ? yaml.dump(doc, { lineWidth: -1 }) : text
}

/** A service's sysctls, a map or a KEY=value list */
const sysctlsOf = (v: unknown): Record<string, unknown> => Array.isArray(v)
  ? Object.fromEntries(v.map(e => { const [key, ...value] = String(e).split('='); return [key, value.join('=')] }))
  : v && typeof v === 'object' ? v as Record<string, unknown> : {}

/**
 * A sandbox's compose file with the kernel settings (sysctls) that its runtime's file gives a new sandbox, its own others
 * kept; the text unchanged when it has them. The runtime: as wantedImage finds it.
 */
function withRuntimeSysctls(text: string): string {
  const doc = yaml.load(text) as Compose | null
  const sandbox = doc?.services?.sandbox
  if (!sandbox) return text
  const runtimes = listRuntimes(undefined, readRuntime), named = (name: string | undefined) => runtimes.find(r => r.name === name)
  const runtime = named(runtimeLabelOf(sandbox)) ?? named(imageKind(sandbox.image))
  const wanted = sysctlsOf((runtime?.docker_compose as Compose | undefined)?.services?.sandbox?.sysctls), have = sysctlsOf(sandbox.sysctls)
  if (Object.entries(wanted).every(([key, value]) => have[key] === value)) return text
  sandbox.sysctls = { ...have, ...wanted }
  return yaml.dump(doc, { lineWidth: -1 })
}

/** daemon.json with log rotation for the sandbox's containers, when it has no log settings of its own; null otherwise. */
export function withLogRotation(text: string): string | null {
  let cfg: Record<string, unknown>
  try { cfg = JSON.parse(text) as Record<string, unknown> } catch { return null }
  if (cfg['log-driver'] !== undefined || cfg['log-opts'] !== undefined) return null
  return JSON.stringify({ ...cfg, ...DOCKER_LOGS }, null, 2)
}

/** A runtime on this OCI runtime: by its runtime file, or, when that cannot be read, by its image tag's suffix. */
const runsOn = (runtime: string, image: string, oci: string, kind: string): boolean => {
  const have = ociRuntimeOf(runtime)
  return have !== null ? have === oci : imageKind(image) === kind
}

/** No sandbox is on gVisor and Docker does not have it: nobody waits for its version. In doubt false */
async function gvisorUnused(flatDir?: string): Promise<boolean> {
  try {
    if ((await dockerRuntimes()).includes('gvisor')) return false
    return roundEntries(flatDir).every(({ dir }) => {
      const sandbox = (yaml.load(fs.readFileSync(`${dir}/docker-compose.yml`, 'utf8')) as Compose | null)?.services?.sandbox
      return !runsOn(runtimeLabelOf(sandbox) ?? '', String(sandbox?.image), 'gvisor', 'gvisor')
    })
  } catch { return false }
}

/**
 * The images to move to: without those of the runtimes on sysbox-runc (sysbox, sysbox-vm) where the host's sysbox cannot
 * run them, or its version is unknown; likewise kata and gvisor. By the runtime file's OCI runtime, not the tag's suffix.
 */
export async function imagesThisHostRuns(images: Record<string, string>, flatDir?: string): Promise<Record<string, string>> {
  const [sysbox, kata, gvisor] = [await sysboxVersion(), await kataVersion(), await gvisorVersion()]
  const others = { ...images }
  if (!(sysbox && sysboxNewEnough(sysbox))) {
    const log = sysbox ? console.warn : console.log // no version: most often a host without sysbox, nothing to warn of
    log(`[image] sysbox ${sysbox ? versionText(sysbox) : 'version unknown'}: -sysbox sandboxes stay on their image, the new one needs sysbox ${versionText(MIN_SYSBOX)} or newer`)
    for (const [runtime, image] of Object.entries(others)) if (runsOn(runtime, image, 'sysbox-runc', 'sysbox')) delete others[runtime]
  }
  if (!(kata && kataNewEnough(kata))) {
    const log = kata ? console.warn : console.log
    log(`[image] kata ${kata ? versionText(kata) : 'version unknown'}: -kata sandboxes stay on their image, the new one needs kata ${versionText(MIN_KATA)} or newer`)
    for (const [runtime, image] of Object.entries(others)) if (runsOn(runtime, image, 'kata', 'kata')) delete others[runtime]
  }
  if (!(gvisor && gvisorNewEnough(gvisor))) {
    const log = gvisor ? console.warn : await gvisorUnused(flatDir) ? () => {} : console.log
    log(`[image] gvisor ${gvisor ? gvisorText(gvisor) : 'version unknown'}: -gvisor sandboxes stay on their image, the new one needs gvisor ${gvisorText(MIN_GVISOR)} or newer`)
    for (const [runtime, image] of Object.entries(others)) if (runsOn(runtime, image, 'gvisor', 'gvisor')) delete others[runtime]
  }
  return others
}

/**
 * Sandboxes made before ran foxglove 0.11.0 (runc 1.2.2: CVE-2025-31133, -52565, -52881, a container in the
 * sandbox could break out into it; Docker 27 and containerd 2.0.0), and their dockerd kept every container's log
 * without limit. Moves them to the runtimes' image and adds log rotation to their daemon.json, then recreates the
 * containers: started if it was running or its last start failed, otherwise left stopped (asleep); a deep-sleeping one
 * only gets its files rewritten. A host on an older sysbox than the new image needs keeps its -sysbox sandboxes as they
 * are, until a start of Purgatorium after sysbox's upgrade. Returns the migrated sandbox names.
 */
export async function migrateSandboxImage(flatDir?: string, allImages: Record<string, string> = runtimeImages()): Promise<string[]> {
  const entries = roundEntries(flatDir)
  const images = await imagesThisHostRuns(allImages, flatDir)
  const migrated: string[] = []
  for (const { name, dir } of entries) {
    const composePath = `${dir}/docker-compose.yml`, daemonPath = `${dir}/daemon.json`
    let original: string
    try { original = fs.readFileSync(composePath, 'utf8') } catch { continue }
    let next: string | null
    try { next = movedImage(original, images) } catch { continue }
    let daemon: string | null = null
    try { daemon = fs.readFileSync(daemonPath, 'utf8') } catch { /* none */ }
    const rotated = daemon === null ? null : withLogRotation(daemon)
    // dockerd reads daemon.json when it starts: alone, log rotation waits for the sandbox's next recreate
    if (next === null) {
      if (rotated !== null) fs.writeFileSync(daemonPath, rotated)
      continue
    }
    if (skipHeld('image', name, dir) || skipNotMoved('image', name)) continue
    try {
      if (rotated !== null) fs.writeFileSync(daemonPath, rotated)
      rewriteSandboxFile(composePath, next)
      const state = await getSandboxState(name)
      if (state) {
        if (state.status === 'running' || state.error) {
          await composeUp(composePath)
          // The sandbox container is new: Sablier has no session for it, and the old session of its frps and socat
          // runs out and stops them while it keeps running, out of reach (no router) and never asleep. A session
          // opened now covers the whole group, as after any other start.
          const { markWoken } = await import('./executor/busy')
          markWoken(name)
          // A new run: the web opens its session from its event
          ;(await import('./executor/events')).announceStarted(name, path.dirname(composePath))
        } else await composeCreate(composePath)
      }
      migrated.push(name)
      console.log(`[image] ${name}: on ${String((yaml.load(next) as Compose).services?.sandbox?.image)}`)
    } catch (err) {
      rewriteSandboxFile(composePath, original) // retried on the next start
      if (daemon !== null) fs.writeFileSync(daemonPath, daemon)
      if (!heldMeanwhile('image', name, err)) console.error(`[image] ${name} failed:`, err instanceof Error ? err.message : err)
    }
  }
  return migrated
}

/**
 * withCurrentImage, and in the same write what its runtime's sandboxes now have for stopping (withSleepPrune) and as
 * kernel settings: the recreate that follows applies them all together. Null: no newer image to move to.
 */
export function movedImage(text: string, images: Record<string, string>): string | null {
  const next = withCurrentImage(text, images)
  return next === null ? null : withRuntimeSysctls(withSleepPrune(next, sleepPruneSetting()))
}

/** Purgatorium's SLEEP_PRUNE as written into compose files. */
export const sleepPruneSetting = (): 'on' | 'off' => process.env.SLEEP_PRUNE === 'off' ? 'off' : 'on'

/** Container states in which a recreate leaves the sandbox as it was: stopped. Anything else may be running. */
const STOPPED = new Set(['exited', 'created', 'dead'])

/**
 * Sandboxes whose compose file has another SLEEP_PRUNE than Purgatorium's (it was changed in .env since): the file
 * gets the current one (and the grace period, withSleepPrune). An asleep sandbox's container is recreated from it,
 * still stopped (never started: its last prune line is kept first, the old container's log goes with it); a
 * deep-sleeping one has no containers and only gets the file; a running one only gets the file, and its container is
 * made anew at its next wake (recreateIfSleepPruneChanged), so the stop before that cleans with the old setting.
 * A file without SLEEP_PRUNE (a sandbox the image migration has not moved yet) and a held sandbox are left alone.
 * Runs after migrateSandboxImage. Returns the names whose file changed.
 */
export async function reconcileSleepPrune(flatDir?: string, setting: 'on' | 'off' = sleepPruneSetting()): Promise<string[]> {
  const entries = roundEntries(flatDir)
  const changed: string[] = []
  for (const { name, dir } of entries) {
    const composePath = `${dir}/docker-compose.yml`
    let original: string, next: string
    try {
      original = fs.readFileSync(composePath, 'utf8')
      const have = sleepPruneOf(original)
      if (have === undefined || have === setting) continue
      next = withSleepPrune(original, setting)
    } catch { continue }
    if (next === original || skipHeld('sleep-prune', name, dir) || skipNotMoved('sleep-prune', name)) continue
    try {
      rewriteSandboxFile(composePath, next)
      const state = await getSandboxState(name)
      if (state && STOPPED.has(state.status)) {
        await keepLastPrune(name)
        await composeCreate(composePath)
      }
      changed.push(name)
      console.log(`[sleep-prune] ${name}: SLEEP_PRUNE=${setting}${state ? (STOPPED.has(state.status) ? ' (container recreated, still asleep)' : ' (from its next wake)') : ''}`)
    } catch (err) {
      rewriteSandboxFile(composePath, original) // retried on the next start
      if (!heldMeanwhile('sleep-prune', name, err)) console.error(`[sleep-prune] ${name} failed:`, err instanceof Error ? err.message : err)
    }
  }
  return changed
}
