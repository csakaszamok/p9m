import { allGrants, nameTakenByGrant } from '../appNames'
import { conflictingRawName, existingRawNames, freeRawName } from '../sandboxNames'
import { deepSleepMeta } from '../deepSleeping'
import type { CreateArgs } from './ops'
import type { CreatedSandbox, Removed, StartAnswer, WakeAnswer } from './types'
import { appsDomain } from '../domains'
import { publicUrl } from '../publicUrl'
import { frpsToml, newFrpsApiPassword } from '../frpsApi'
import { createStepTimer } from '../stepTimer'
import { startIntervalSupported, withoutStartInterval } from '../healthcheckCompat'
import fs from 'fs'
import path from 'path'
import yaml from 'js-yaml'
import crypto from 'node:crypto'
import vm from 'node:vm'
import bcrypt from 'bcryptjs'
import { generateCertBundle } from '../tls'
import { rsaKeys } from './rsaStock'
import { boostStart } from './startBoost'
import { loadTemplate, type SandboxTemplate } from '../templateLoader'
import { loadRuntime, type RuntimeEgress, type SandboxRuntime } from '../runtimeLoader'
import { assertHardened, rememberLooks } from './hostFolders'
import { assertNeededMount, createMounts } from './createMounts'
import { hostMountRoots, type HostMount } from '../hostMounts'
import { stampCapabilities } from '../capabilities'
import { writePorts } from '../declaredPorts'
import { appHostsFromCompose } from '../appUrls'
import { asCreate, creatingDone, isCreating, markCreating, markWoken, wokenAtOf } from './busy'
import { announceStarted, announceStopped } from './events'
import { bringStackUp } from './starterStack'
import { ExecutorError } from './errors'
import { dropInner } from './innerLink'
import { claimName, nameRemoved, refuseOthersName } from './nameOwners'
import { CleaningUpError, beginRemoval, pendingRemoval, removalFailed, removalGone } from './removals'
import { incarnationOf, newIncarnation } from './runs'
import { writeAuthorizedKeys, createGeneratedKey } from './sshKeys'
import { resourceDefaults, memoryForCompose, type Limits } from '../resources'
import { rawNameOf, sandboxName } from '../naming'
import { writtenSleep } from '../sleepSettings'
import { containerRunState, listManagedContainers, resolveHostSandboxesDir, execRun, type SandboxMeta } from '../docker'
import { identityOf, NOBODY } from '../sandboxIdentity'
import { isNobodys, sandboxDir, sandboxParent, newSandboxDir, archiveRoot, ownerDirName, sandboxesDir, forgetSandboxDir, sandboxesMounted, SANDBOX_NAME } from '../sandboxPaths'
import { keepLastPrune, recreateIfSleepPruneChanged } from '../sleepPrune'
import { endStopUnderWay } from './stopUnderWay'
import { composeUp, composeStop, composeStart, composeDown, composeUpInner, startUnderWay } from '../compose'
import { concurrency } from '../concurrency'
import { isRemoving, removeOnce, refuseIfRemoving } from '../removing'
import { sandboxHasSsh } from '../sandboxSsh'
import { diskDefault, withDiskLimit } from '../diskUsage'
import { measurementDone } from '../diskSampler'
import { copySandboxDir, copySandboxFiles } from '../sandboxFs'
import { assertNotHeld, HeldError, holdOf, HOLD_FILE } from '../hold'
import { failHold, holdSandbox, resumeDone, wakeAfterHold } from '../holdWrite'
import { jobToCreate } from '../backup/restoreJobs'
import { anyStartOf, claimStart, clearStartClaim, startBeside, startFrom, startInProgress, type StartClaim } from '../startClaim'
import { backupState, MANIFEST_FILE, STATE_FILE, type BackupState } from '../backup/state'
import { syncTree } from '../atomicWrite'
import { UNFINISHED_FILE } from './archived'
import { recordDeleted } from '../backup/stateWrite'
import { hashPassword } from '../passwordHash'
import { ownHostTaken, uiHost } from '../uiHost'
import { userHost } from '../userHost'
import { listProjectVolumes, exportVolume, holdsDiskFile, volumeExcludes, removeVolume, stopProjectContainers, removeProjectContainers } from '../project'
import { freeSubnet, subnetLock } from '../sandboxSubnet'
import { LOG_ROTATION, withLogLimits } from '../logMigration'
import { defaultTemplateName } from '../defaultTemplate'
import { markSleptByHand } from '../sleptByHand'
import { LOCK_FILE, LockedError, lockOf } from '../lock'
import { markAsleepNow } from '../lockWrite'
import { egressNet, egressPendingWhy, egressStatusSettled, forgetGateways, freeEgressIp } from '../egress/gateways'
import { withGateway, type GatewayPlace } from '../egress/compose'
import { MOVE_FILE } from '../egress/state'
import { KeysOpenError, letWebRead } from '../webUser'
import { newState } from '../egress/ranges'
import { applyMode, writeState } from './egressFiles'
import { envoyBeforeStart, imageBeforeStop } from '../egress/beforeStart'
import { NoGatewayImage, noteNoImage, stillNoImage } from '../egress/noImage'
import { isStackName } from '../dockerFilter/sandboxLabels'
import { sandboxesVolume, systemVolume } from '../dockerFilter/volumeNames'
import { usesSystemVolume, withFilesVolume } from '../composeFiles'
import { stackOfFiles } from './ownFolders'
import { assertFoldersThere } from './refusedStarts'
import { noteFailedStart, startWasRefused } from '../mountRefusal'
import { assertMayStart } from './hostRoots'
import { fileTurn, forgetMove, isBarred, moveProblem, movingStopped, startedAgain } from './moveState'
import { isPaused, listedStops, pausing, stopOfListed } from './pausedList'
import { removeLeftHolders } from './holders'
import { assertOwnHolder, cleanUnusedBases, ensureBase, dropOldSystem, hasSystemVolume, LOST_FILE, makeSystem, noteArchived, noteHalfMade, notNeeded, removeHolder, removeSystemVolume, systemDirsOf, SYSTEM_FOLDER, volumesToArchive, wasArchived, withSystemVolume, type Base } from './systemBase'

// The key files sshd in a sandbox makes (foxglove's sshd-prepare.sh), private and public
const HOST_KEY_FILES = ['ed25519', 'ecdsa', 'rsa'].flatMap(t => [`ssh_host_${t}_key`, `ssh_host_${t}_key.pub`])

/** CoreDNS's config for a runtime with a dns service (Kata): everything to Docker's embedded DNS, briefly cached. */
export const COREFILE = '.:53 {\n  forward . 127.0.0.11\n  cache 5\n  errors\n}\n'

/** Behind the egress gateway: a refusal is not cached, so a name allowed a moment later resolves at the next try. */
export const GATEWAY_COREFILE = '.:53 {\n  forward . 127.0.0.11\n  cache 5 {\n    disable denial\n  }\n  errors\n}\n'

/** The sandbox's directory; for an unknown one a path that does not exist (reads then fail as before). */
const dirOf = (name: string) => sandboxDir(name) ?? `${sandboxParent(name)}/${name}`

/** Removes an owner directory its last sandbox has left. */
function removeEmptyOwnerDir(dir: string): void {
  const parent = path.posix.dirname(dir)
  if (path.posix.dirname(parent) !== sandboxesDir()) return
  try { if (fs.readdirSync(parent).length === 0) fs.rmdirSync(parent) } catch { /* gone or not empty */ }
}

/** ${key} → value; a $ in a value becomes $$ so docker compose keeps it literal. */
function applyVarsText(text: string, vars: Record<string, string>): string {
  let str = text
  for (const [key, value] of Object.entries(vars)) {
    str = str.split(`\${${key}}`).join(value.replace(/\$/g, '$$$$'))
  }
  return str
}

export function applyVars(composeObj: Record<string, unknown>, vars: Record<string, string>): string {
  return applyVarsText(yaml.dump(composeObj, { lineWidth: -1 }), vars)
}


async function runBeforeScript(
  script: string,
  ctx: { name: string; rawName: string; hostDomain: string; scheme: string }
): Promise<Record<string, string>> {
  const context = vm.createContext({ crypto, fs, path, bcrypt, ...ctx, console })
  const result = await vm.runInNewContext(`(async () => { ${script} })()`, context) as unknown
  return result && typeof result === 'object' ? result as Record<string, string> : {}
}

/**
 * Before a start: one made before 0.26 is made anew by it, and runs then (true). One that cannot be is started on the
 * containers it has, as long as it has any that may be (assertMayStart).
 */
async function madeAnew(name: string, hasContainers: boolean): Promise<boolean> {
  const { moveSandbox, NotMovedError } = await import('../subpathMigration')
  try {
    const did = await moveSandbox(name, { start: true })
    refuseIfRemoving(name) // a delete since: its archive is being written
    if (did === 'moved') return true
  } catch (err) {
    refuseIfRemoving(name)
    if (!hasContainers || !(err instanceof NotMovedError) || err.renamed || err.barred) throw err
    await assertMayStart(name, err.message)
    console.warn(`[start] ${name}: started on its old containers, it could not be made anew (${err.log})`)
    return false
  }
  await assertMayStart(name)
  return false
}

/** Starts a sandbox that does not run (`status`). */
async function startContainers(name: string, status: string): Promise<void> {
  try { await startThem(name, status) } catch (err) {
    noteFailedStart(name, err)
    if (err instanceof NoGatewayImage) { noteNoImage(name, err); console.error(`[egress] ${err.message}`) }
    throw err
  }
}

async function startThem(name: string, status: string): Promise<void> {
  const composePath = `${dirOf(name)}/docker-compose.yml`
  // Its address reaches p9m until the router is back: a waiting page, not "does not reach the sandbox"
  markWoken(name)
  if (await madeAnew(name, status !== 'deep_sleep')) return
  // Its gateway's Envoy file as its rules say now (they may have been changed behind Purgatorium's back)
  await envoyBeforeStart(name)
  // Deep sleep removed the containers: recreate them instead of starting
  if (status === 'deep_sleep') await composeUp(composePath)
  // A SLEEP_PRUNE changed while it ran: its container is made anew from the file first (data in volumes)
  else { await endStopUnderWay(name, composePath); await keepLastPrune(name); await recreateIfSleepPruneChanged(name, composePath); await composeStart(composePath) }
  startedAgain(name)
  void dropOldSystem(name)
  // The web opens its session from this (services/executorEvents.ts)
  announceStarted(name, dirOf(name))
}

/** The sandbox's containers' logs, rotated: an app that logs without end must not fill the sandbox's disk. */
export const DOCKER_LOGS = { 'log-driver': 'json-file', 'log-opts': LOG_ROTATION }

/** The sandbox's dockerd settings: the Docker Hub cache as its mirror, the ghcr.io cache (pulled by name: dockerd
 * mirrors only Docker Hub) and the p9m registry as insecure registries (plain http, or reached through Traefik on the
 * internal network, whose public certificate the sandbox cannot verify). */
export function daemonJson(hostDomain: string, runtimeDaemonJson: Record<string, unknown> = {}): string {
  const cacheHost = process.env.REGISTRY_CACHE_HOST ?? 'registry-cache:5000'
  const ghcrCacheHost = process.env.REGISTRY_CACHE_GHCR_HOST ?? 'registry-cache:5001'
  return JSON.stringify({ 'registry-mirrors': [`http://${cacheHost}`], 'insecure-registries': [cacheHost, ghcrCacheHost, `registry.${hostDomain}`], ...DOCKER_LOGS, ...runtimeDaemonJson }, null, 2)
}


/** restartSandbox, within its start claim (own: null when another start holds it). */
async function restartWithClaim(name: string, own: StartClaim | null): Promise<StartAnswer> {
  await stopOfListed(name)
  refuseIfRemoving(name)
  let sandbox = await sandboxOps.getSandbox(name), noImage: Error | null = null
  if (sandbox.status === 'running') {
    noImage = await imageBeforeStop(name) // a pull may take minutes: it runs on meanwhile, or falls asleep
    refuseIfRemoving(name)
    sandbox = await sandboxOps.getSandbox(name)
  }
  // Restarting a stopped sandbox wakes it: within the owner's limits, like any wake
  if (sandbox.status !== 'running') return sandboxOps.startSandbox(name, own ? { claim: own } : {})
  assertNotHeld(`${dirOf(name)}/docker-compose.yml`) // before it is stopped
  markWoken(name) // while it restarts, its address reaches p9m: a waiting page
  if (await madeAnew(name, true)) return { result: 'running' }
  await assertOwnHolder(name) // stopped, it could not start again
  await composeStop(`${dirOf(name)}/docker-compose.yml`)
  await dropInner(name)
  await keepLastPrune(name)
  await recreateIfSleepPruneChanged(name, `${dirOf(name)}/docker-compose.yml`)
  await envoyBeforeStart(name, noImage)
  try { await composeStart(`${dirOf(name)}/docker-compose.yml`) } catch (err) {
    if (err instanceof HeldError) wakeAfterHold(name) // held since the stop: started afterwards
    throw err
  }
  startedAgain(name)
  void dropOldSystem(name)
  markWoken(name)
  announceStarted(name, dirOf(name))
  return { result: 'running' }
}

/** The start a visit began (wakeSandbox), per sandbox: how it ended */
const wakes = new Map<string, Promise<{ ok: boolean; ms?: number }>>()

/** What a sandbox is made with; owner NOBODY: for the pool, whose folder is there already (pool/marker.ts) */
export interface MakeArgs { rawName: string; dir: string; owner: string; template: string; runtime: string; limits: Limits; disk?: number; idleTimeout?: string; deepSleepAfter?: string; innerStack: boolean; mounts?: HostMount[] }

/** What the rest of a create needs to know of it */
export interface Made { certs: ReturnType<typeof generateCertBundle> | null; extras: Record<string, string>; template: SandboxTemplate; innerText?: string; appDomain: string; registryUrl: string; hasFrps: boolean; timer: ReturnType<typeof createStepTimer> }

/** Its name is another sandbox's: a create that drew it draws another one */
const nameTaken = (why: string) => Object.assign(new Error(why), { code: 'NAME_TAKEN' })
const DRAW_AGAIN = ['NAME_TAKEN', 'CLEANING_UP', 'NAME_OWNED']

// ---- The files a create writes that hold neither certificates nor what is its owner's. The pool's key is made of the
// same (pool/key.ts), so all that goes into one of them has to come through here

type Services = Record<string, unknown>
const servicesOf = (runtime: SandboxRuntime): Services => (runtime.docker_compose.services ?? {}) as Services

/** Beside the compose file, by name */
export function configFiles(runtime: SandboxRuntime, gated: boolean, tokens: { frpToken: string; frpsApiPassword: string }): Record<string, string> {
  const services = servicesOf(runtime)
  return {
    ...(runtime.capabilities?.docker !== false ? { 'daemon.json': daemonJson(process.env.HOST_DOMAIN ?? 'lvh.me', { ...runtime.daemon_json, ...(gated ? runtime.egress?.daemon_json : {}) }) } : {}),
    ...('frps' in services ? { 'frps.toml': frpsToml(tokens.frpToken, tokens.frpsApiPassword) } : {}),
    ...('dns' in services ? { Corefile: gated ? GATEWAY_COREFILE : COREFILE } : {}),
  }
}

export interface VarsOf {
  name: string; rawName: string; runtime: string; template: string; createdAt: string; stack: string; own: string; owner: string
  frpToken: string; frpsApiPassword: string; limits: Limits; sleep: { idleTimeout: string; deepSleepAfter: string }
  system: { system_base: string; system_dir: string } | null
}
/** The ${variables} of its compose file */
export const composeVars = (o: VarsOf): Record<string, string> => ({
  name: o.name,
  raw_name: o.rawName,
  runtime_name: o.runtime,
  template_name: o.template,
  // p9m.compose label: "edited" on sandboxes made from a changed compose text before it was removed
  compose_source: 'template',
  created_at: o.createdAt,
  // Its files are subpaths of the volume of opt/sandboxes (services/composeFiles.ts)
  files_volume: sandboxesVolume(o.stack),
  sandbox_path: o.own,
  host_domain: appsDomain(),
  frp_token: o.frpToken,
  frps_api_auth: `p9m:${o.frpsApiPassword}`,
  // Names the sandbox reaches through its socat (Traefik): the registry, the UI and the users' address (the UI's when off)
  registry_host: `registry.${process.env.HOST_DOMAIN ?? 'lvh.me'}`,
  ui_host: uiHost(),
  user_host: userHost() ?? uiHost(),
  idle_timeout: o.sleep.idleTimeout,
  deep_sleep_after: o.sleep.deepSleepAfter,
  owner: JSON.stringify(o.owner),
  cpus: String(o.limits.cpus),
  memory: memoryForCompose(o.limits.memory),
  // The inner Docker's disk in MiB: only the qemu runtime uses it (VM_DOCKER_DISK_MB)
  disk_mb: String(Math.round(diskDefault().bytes / 1024 ** 2)),
  // SLEEP_PRUNE=off: the inner Docker keeps its dangling images and build cache when the sandbox stops
  sleep_prune: process.env.SLEEP_PRUNE === 'off' ? 'off' : 'on',
  // Where the overlays' lower folders are (the base this sandbox is pinned to), and its own upper ones
  ...o.system,
})

/** The runtime's compose file for a new sandbox, its ${variables} and its gateway not in it yet */
export async function newComposeDoc(runtime: SandboxRuntime, system: boolean, stack: string): Promise<Record<string, unknown>> {
  // start_interval (a router sooner) needs Docker Engine 25: taken out below it, or compose refuses the file
  // Every container's log rotated on the host (withLogLimits)
  const doc = withLogLimits((await startIntervalSupported()) ? runtime.docker_compose : withoutStartInterval(runtime.docker_compose))
  // What the runtime provides goes with the sandbox (capabilitiesOf reads it from here)
  stampCapabilities(doc, runtime.capabilities)
  if (system) withSystemVolume(doc, stack)
  return doc
}

/** A copy of it with its egress gateway */
export function gatedDoc(doc: Record<string, unknown>, name: string, place: GatewayPlace, stack: string): Record<string, unknown> {
  const gated = structuredClone(doc)
  withGateway(gated, name, place)
  withFilesVolume(gated, stack) // there already, but in a runtime of one's own that mounts none of the files
  return gated
}

/**
 * What of a sandbox is its owner's: their keys, its own key pair, its registry password, and which sandbox of its name
 * it is (the web never takes an event of an earlier one for it).
 */
export async function makeItTheirs(dir: string, { name, ownerKeys, sshKeys }: { name: string; ownerKeys: string[]; sshKeys?: string[] }): Promise<{ incarnation: string; registryPassword: string; sshPrivateKey?: string }> {
  if (sshKeys?.length) fs.writeFileSync(`${dir}/ssh-extra-keys`, sshKeys.map(k => `${k}\n`).join(''))
  const sshPrivateKey = sandboxHasSsh(name) ? createGeneratedKey(name) : undefined
  // Last, and whole: a VM may show a file it has just read as it was for a second
  writeAuthorizedKeys(name, ownerKeys)
  const registryPassword = crypto.randomBytes(16).toString('hex')
  fs.writeFileSync(`${dir}/registry.hash`, await hashPassword(registryPassword), { mode: 0o600 })
  return { incarnation: newIncarnation(dir), registryPassword, ...(sshPrivateKey ? { sshPrivateKey } : {}) }
}

/** The owner's keys as lines: their statement was checked by then (inProcess/lifecycle.ts) */
type Creating = Omit<CreateArgs, 'ownerKeys'> & { ownerKeys: string[]; notFromPool?: string | null }

/**
 * What is done to a sandbox's containers and folder. What needs the network around it (its Sablier session, its
 * Traefik route) is the web's: services/sandbox.ts.
 */
export const sandboxOps = {
  /** As Docker lists it, or in deep sleep, as its compose file says. */
  async getSandbox(name: string): Promise<SandboxMeta> {
    const meta = (await listManagedContainers()).find(c => c.name === name) ?? deepSleepMeta(name)
    if (!meta) throw new Error(`Sandbox not found: ${name}`)
    return meta
  },

  /** Creates a sandbox; while it does, a request to its address waits instead of starting it (wake.ts). */
  createSandbox(asked: Creating): Promise<CreatedSandbox> { return asCreate(() => this.createAny(asked)) },

  async createAny(asked: Creating): Promise<CreatedSandbox> {
    // One that asks for nothing of its own may be one that already runs
    const r = await (await import('./pool/give')).tryReady(asked, asked.ownerKeys)
    if ('given' in r) return r.given
    const args = { ...asked, notFromPool: r.why }
    const { rawName } = args
    if (rawName !== undefined) return this.createNamed({ ...args, rawName })
    // Drawn from the folders; its create looks at Docker's list too. Another create may take it meanwhile: another one then
    for (let attempt = 1; attempt <= 3; attempt++) {
      const drawn = freeRawName()
      if (!drawn) break
      try { return await this.createNamed({ ...args, rawName: drawn }) } catch (err) {
        if (!DRAW_AGAIN.includes((err as { code?: string }).code ?? '')) throw err
      }
    }
    throw new ExecutorError(503, 'No free sandbox name was found')
  },

  async createNamed(args: Creating & { rawName: string }): Promise<CreatedSandbox> {
    const name = sandboxName(args.rawName)
    // One at a time per name: a second create of the same name (another user at the same moment) passed the
    // "does it exist" check before the first made its directory, and both worked on one sandbox
    if (!markCreating(name)) throw nameTaken(`Sandbox already exists: ${name}`)
    try { return await this.createSandboxUnmarked(args) } finally { creatingDone(name) }
  },

  /**
   * The part of a create that is about no owner: from the checks to its containers' start. beforeUp puts in whose it is
   * (makeItTheirs), before anything of it runs; authorized_keys has to be there by then, or its container does not start.
   */
  async makeSandbox({ rawName, dir, owner, template: templateName, runtime: runtimeName, limits, disk, idleTimeout, deepSleepAfter, innerStack, mounts = [] }: MakeArgs, beforeUp: () => Promise<void>): Promise<Made> {
    let createInnerStack = innerStack
    const hostAddress = process.env.HOST_ADDRESS ?? '127.0.0.1'
    const hostDomain = process.env.HOST_DOMAIN ?? 'lvh.me'
    const registryUrl = `registry.${hostDomain}`
    // The sandbox's own addresses (apps, TCP, Docker): ${host_domain} in runtimes and templates, hostDomain in a before_script
    const appDomain = appsDomain()
    const name = sandboxName(rawName)
    // One line at the end says where the time went
    const timer = createStepTimer()

    // One for the pool has its folder already, with the marker in it (pool/marker.ts): nothing of it is there without
    const pool = owner === NOBODY
    const there = sandboxDir(name)
    if (pool ? there !== dir : there !== null) throw nameTaken(`Sandbox already exists: ${name}`)
    assertFoldersThere('No sandbox is made')
    // It was another user's: whoever asks, their images may still be there
    refuseOthersName(rawName, owner)
    // Removed, and the web not done forgetting it: a new one would meet what it knew of the old one
    if (pendingRemoval(name)) throw new CleaningUpError(name)
    if (!sandboxesMounted()) throw new Error('opt/sandboxes is not mounted from the host (see docker-compose.yml): a sandbox created now would be lost')
    forgetMove(name) // of one whose folder was taken away by hand
    const existing = await listManagedContainers({ fresh: true, nobodys: true })
    const rawNames = existingRawNames(existing)
    if (pool && !existing.some(c => c.name === name)) rawNames.delete(rawName)
    // Same raw name under another prefix (SANDBOX_PREFIX changed) would share every URL.
    if (rawNames.has(rawName)) throw nameTaken(`Sandbox already exists: ${rawName}`)

    const conflict = conflictingRawName(rawName, rawNames)
    if (conflict) {
      throw nameTaken(`Sandbox name "${rawName}" conflicts with an existing sandbox: ${conflict}`)
    }
    // An app name granted to another sandbox (app-names.json) would answer for this one's addresses
    const held = nameTakenByGrant(rawName, allGrants().map(g => g.grant))
    if (held) throw new Error(`Sandbox name "${rawName}" is held by an app name granted to another sandbox: ${held}`)
    // Its router would also answer for one of Purgatorium's own addresses (a UI_HOST of console-admin.<domain>)
    const own = ownHostTaken(rawName)
    if (own) throw new Error(`Sandbox name "${rawName}" would take Purgatorium's own address ${own}`)
    // Its frps answers under the sandbox's name beside Purgatorium's own services (docker-filter refuses it too)
    if (isStackName(name)) throw new Error(`Sandbox name "${rawName}" is not possible: ${name} is one of Purgatorium's own services`)

    // Both before anything is written: an unknown name must not leave a half-made sandbox dir behind
    const runtime = loadRuntime(runtimeName)
    const template = loadTemplate(templateName)
    // Where opt/sandboxes is on the host: docker-filter needs it for the volume that sandboxes mount their files from. /opt/sandboxes without HOST_SANDBOXES_DIR is resolveHostSandboxesDir's "cannot
    // tell": a sandbox mounted under a guess restarts for ever, so none is made
    const hostSandboxesDir = await resolveHostSandboxesDir()
    if (hostSandboxesDir === '/opt/sandboxes' && !process.env.HOST_SANDBOXES_DIR) {
      throw new Error("Purgatorium cannot tell where opt/sandboxes is on the host (it could not inspect its own container): set HOST_SANDBOXES_DIR in .env to its full path (e.g. /opt/p9m/opt/sandboxes), then docker compose up -d")
    }
    const stack = await stackOfFiles()

    const services = servicesOf(runtime)
    const hasFrps = 'frps' in services
    // Out through an egress gateway: the firewall is on (Purgatorium is on egress-net) and the runtime says on what
    // network. Otherwise the sandbox is made as it was before the firewall. Wanted but not ready (Purgatorium's start
    // has no answer yet, or got none): waited for a while, then refused; never made without its gateway
    let network: RuntimeEgress['network'] | null = null
    if (runtime.egress) {
      const status = await egressStatusSettled()
      if (status === 'pending') throw new Error(egressPendingWhy())
      if (status === 'active') network = runtime.egress.network
    }
    // Its own subnet (Kata: the dns service's fixed address; the gateway's /28). Asked here too, before anything is
    // written, so a full pool leaves no half-made sandbox directory; the block itself is taken under the lock below
    const needsSubnet = network !== null || JSON.stringify(runtime.docker_compose).includes('${subnet}')
    const likely = needsSubnet ? await freeSubnet() : null
    // A full egress-net, or a runtime file the gateway cannot make safe (withGateway refuses it): refused here too
    if (network) withGateway(structuredClone(runtime.docker_compose), name, { network, block: likely!, egressIp: freeEgressIp(), via: egressNet().via, own: '' })

    // Last of the checks, as it takes a container a folder; still before anything is written. A restore makes no stack,
    // and its backup had no host folder in it
    if (createInnerStack) assertNeededMount(template, mounts)
    const look = rememberLooks()
    const mounted = await createMounts(mounts, runtime.docker_compose, { stack, look })

    // <raw>-docker.<domain>: where a Docker CLI reaches this dockerd through the gateway (TLS passed through)
    timer.lap('checks')
    // A runtime that runs no Docker: no Docker certificates, daemon.json, inner folder or inner stack
    const runsDocker = runtime.capabilities?.docker !== false
    if (!runsDocker) createInnerStack = false
    const certs = runsDocker ? generateCertBundle(hostAddress, name, 2048, [`${rawName}-docker.${appDomain}`], rsaKeys) : null
    timer.lap('certificates')
    // System folders as overlays of the image's base (sysbox-vm): the base made the first time its image is used, before
    // anything is written
    const systemDirs = systemDirsOf(JSON.stringify(runtime.docker_compose))
    let base: Base | null = null
    if (systemDirs.length) {
      const image = (services.sandbox as { image?: unknown } | undefined)?.image
      if (typeof image !== 'string') throw new Error(`Runtime ${runtime.name}: its system folders need the sandbox service's image`)
      base = await ensureBase(image, systemDirs)
      timer.lap('base')
    }
    const createdAt = new Date().toISOString()

    // 0750 with the web's group (letWebRead), closed to others: under Kata the guest writes the bound ssh-host-keys dir
    // as host root and can chmod it, but not this parent, so a setuid file it plants there stays out of reach of
    // unprivileged host users
    // A name of the pool is claimed for the one it is given to
    const undoClaim = pool ? () => {} : claimName(rawName, owner)
    if (!pool) {
      try {
        fs.mkdirSync(path.dirname(dir), { recursive: true })
        fs.mkdirSync(dir, { mode: 0o700 })
      } catch (err) { undoClaim(); throw err }
    }
    if (certs) {
      const serverCertsDir = `${dir}/certs/server`
      const clientCertsDir = `${dir}/certs/client`
      fs.mkdirSync(serverCertsDir, { recursive: true })
      fs.mkdirSync(clientCertsDir, { recursive: true, mode: 0o700 })
      fs.writeFileSync(path.join(serverCertsDir, 'ca.pem'), certs.caCert)
      fs.writeFileSync(path.join(serverCertsDir, 'cert.pem'), certs.serverCert)
      fs.writeFileSync(path.join(serverCertsDir, 'key.pem'), certs.serverKey, { mode: 0o600 }) // the sandbox's dockerd reads it as root
      fs.writeFileSync(path.join(clientCertsDir, 'cert.pem'), certs.clientCert)
      fs.writeFileSync(path.join(clientCertsDir, 'key.pem'), certs.clientKey, { mode: 0o600 })
      fs.writeFileSync(path.join(clientCertsDir, 'ca.pem'), certs.caCert)
    }
    try { letWebRead(dir) } catch (err) { console.warn(`[create] ${name}: ${err instanceof KeysOpenError ? '' : "its folder could not be given to the web's group: "}${err instanceof Error ? err.message : err}`) }

    fs.writeFileSync(`${dir}/instance-name`, rawName)
    // Its gateway could not be set up (the files, the address taken meanwhile), or its system folders: the half-made
    // directory goes, or it would hold the name
    let system: { system_base: string; system_dir: string } | null = null
    const dropHalfMade = async (err: unknown): Promise<never> => {
      if (pool) throw err // whole, by dropPoolSandbox
      if (system) await removeSystemVolume(name).catch(e => console.error(`[create] ${name}: the volume of its system folders stays:`, e instanceof Error ? e.message : e))
      fs.rmSync(dir, { recursive: true, force: true })
      forgetSandboxDir(name)
      removeEmptyOwnerDir(dir)
      forgetGateways()
      undoClaim()
      throw err
    }
    if (base) {
      // It leaves nothing when it fails; and what it refuses to build on is an earlier sandbox's volume, which stays
      system = await makeSystem(name, dir, systemDirs, base).catch(dropHalfMade)
      timer.lap('system folders')
    }
    // Apps from declared ports: none yet, and frpc's include file for them (the machine mounts ports/)
    if (runtime.capabilities?.apps === 'declared') writePorts(name, [], { dir, instance: rawName, domain: appDomain })
    if (runsDocker) fs.mkdirSync(`${dir}/inner`, { recursive: true })

    const tokens = { frpToken: crypto.randomBytes(16).toString('hex'), frpsApiPassword: newFrpsApiPassword() }
    for (const [file, text] of Object.entries(configFiles(runtime, network !== null, tokens))) fs.writeFileSync(`${dir}/${file}`, text)
    if (network) {
      // Its rules, then Envoy's file from them: both there before the gateway's container is made
      try {
        writeState(name, newState())
        await applyMode(name)
      } catch (err) { await dropHalfMade(err) }
    }

    const sleep = writtenSleep(template, owner, { idleTimeout, deepSleepAfter })
    const vars = composeVars({
      name, rawName, runtime: runtime.name, template: template.name, createdAt, stack, own: `${path.basename(path.dirname(dir))}/${name}`,
      owner, ...tokens, limits, sleep, system,
    })
    timer.lap('files')

    let extras: Record<string, string> = {}
    if (createInnerStack && template.before_script) {
      extras = await runBeforeScript(template.before_script, { name, rawName, hostDomain: appDomain, scheme: publicUrl().startsWith('https://') ? 'https' : 'http' })
      Object.assign(vars, extras)
    }

    const runtimeCompose = await newComposeDoc(runtime, system !== null, stack)
    // Its disk limit before it first starts: a restore's data comes after that
    const limited = (text: string) => disk === undefined ? text : withDiskLimit(text, disk)
    const writeCompose = (compose = runtimeCompose) => fs.writeFileSync(`${dir}/docker-compose.yml`, limited(mounted(applyVars(compose, vars))))
    if (needsSubnet) {
      await subnetLock(async () => {
        const block = await freeSubnet()
        Object.assign(vars, block)
        if (!network) { writeCompose(); return }
        // Its address on egress-net too: the first that no compose file names, taken before this one names it
        writeCompose(gatedDoc(runtimeCompose, name, { network, block, egressIp: freeEgressIp(), via: egressNet().via, own: vars.sandbox_path }, stack))
        forgetGateways()
      }).catch(err => network ? dropHalfMade(err) : Promise.reject(err))
    } else writeCompose()
    // The finished file, whatever its runtime put there, before anything is made from it (also for the pool)
    if (hostMountRoots().length) await assertHardened(null, fs.readFileSync(`${dir}/docker-compose.yml`, 'utf8'), { dir, stack, look }).catch(dropHalfMade)
    let innerText: string | undefined
    if (createInnerStack) {
      const inner = applyVars(template.compose, vars)
      fs.writeFileSync(`${dir}/inner/docker-compose.yml`, inner)
      innerText = inner
    }

    // SSH (foxglove sshd reads these): host keys survive re-creation; authorized_keys must exist
    // before compose up, or its container does not start
    fs.mkdirSync(`${dir}/ssh-host-keys`, { recursive: true })
    await beforeUp()

    timer.lap('prepare')
    if (system) noteHalfMade(name, false)
    // Not one for the pool: a user's create goes before it, and nobody waits for its answer. A starter stack, deployed
    // next, pulls through the registry's caches, which its Docker reaches over socat
    const up = createStepTimer()
    const forUser = pool ? {} : { made: (ids: Map<string, string[]>) => boostStart(name, `${dir}/docker-compose.yml`, ids.get('sandbox')?.[0]), beforeSocat: !createInnerStack }
    await composeUp(`${dir}/docker-compose.yml`, 'missing', undefined, { ...forUser, lap: up.lap })
    timer.lap('compose up', up.steps())
    return { certs, extras, template, innerText, appDomain, registryUrl, hasFrps, timer }
  },

  async createSandboxUnmarked({ rawName, innerStack, stackInBackground, idleTimeout, deepSleepAfter, owner, template: templateName, runtime: runtimeName, sshKeys, ownerKeys, limits, disk, restoreJob, mounts, notFromPool }: Creating & { rawName: string }): Promise<CreatedSandbox> {
    const name = sandboxName(rawName), dir = newSandboxDir(owner, name)
    // A restore job's: checked here, whoever asks (a prepared job of this owner, for this name)
    const job = restoreJob === undefined ? null : jobToCreate(restoreJob, owner, name)
    let theirs!: Awaited<ReturnType<typeof makeItTheirs>>
    const { certs, extras, template, innerText, appDomain, registryUrl, hasFrps, timer } = await this.makeSandbox({
      rawName, dir, owner, innerStack, idleTimeout, deepSleepAfter,
      // || : an empty variable (DEFAULT_TEMPLATE= in .env) means unset, as in POST /sandboxes
      template: templateName ?? defaultTemplateName(), runtime: runtimeName ?? await (await import('../defaultRuntime')).defaultRuntime(),
      limits: limits ?? resourceDefaults().limits, disk, mounts,
    }, async () => { theirs = await makeItTheirs(dir, { name, ownerKeys, sshKeys }) })
    const { incarnation, registryPassword, sshPrivateKey } = theirs

    const later = innerText !== undefined && stackInBackground === true
    if (innerText !== undefined && !later) {
      const project = template.inner_project_name ?? 'inner'
      // docker compose runs in the sandbox (see composeUpInner)
      const tries = await composeUpInner(name, project, { exec: execRun })
      timer.lap('inner stack', tries > 1 ? `${tries} tries` : undefined)
    }

    // The apps the inner compose publishes: none without a starter stack
    const expected = innerText === undefined || later ? [] : appHostsFromCompose(innerText, { instance: rawName, project: template.inner_project_name ?? 'inner', domain: appDomain })
    fs.writeFileSync(`${dir}/extras.json`, JSON.stringify(extras))
    // For a restore as new: held for its job before the create answers or its start is announced, under the name's
    // create (no other start or delete of it meanwhile), until its data is loaded. Only once it is made: a hold refuses
    // compose (hold.ts), and its folder must be there. A create that fails before this leaves no hold: the job fails
    if (job) {
      holdSandbox(name, 'restore', false, { restoreJob: job.id })
      // Bound to the incarnation made here: the job's steps after this take only this sandbox of the name
      job.incarnation = incarnation
      // Given up while it was made (too late, the web gave up): it stays held and failed for its owner to delete
      if (job.phase === 'failed') failHold(name, job.message ?? 'Its restore failed')
    }
    console.log(`[create] ${name} made in ${timer.summary()}${notFromPool ? `, not from the pool: ${notFromPool}` : ''}`)
    const run = announceStarted(name, dir) ?? { incarnation, revision: '' }
    if (later) bringStackUp(name, dir, template.inner_project_name ?? 'inner', incarnation)

    return {
      name,
      run,
      docker_host: '',
      ca_cert: certs?.caCert ?? '',
      client_cert: certs?.clientCert ?? '',
      client_key: certs?.clientKey ?? '',
      registry_url: registryUrl,
      registry_username: rawName,
      registry_password: registryPassword,
      extras,
      ...(sshPrivateKey ? { ssh_private_key: sshPrivateKey } : {}),
      // Nothing was deployed on its Docker, so nobody has waited for it
      ...(certs && (innerText === undefined || later) ? { docker_starting: true as const } : {}),
      expected,
      tunnel: hasFrps && innerText !== undefined,
    }
  },

  /** How long its create took, until its addresses answered: for its Details (Created in). */
  async noteCreatedIn(name: string, ms: number): Promise<void> {
    const dir = sandboxDir(name)
    if (dir && Number.isFinite(ms) && ms >= 0) fs.writeFileSync(`${dir}/created-in`, `${Math.round(ms)}\n`)
  },

  /** heldSince: the stop of the hold of that time, not one on purpose: it does nothing once that is over. */
  async stopSandbox(name: string, heldSince?: string): Promise<void> {
    if (heldSince === undefined) resumeDone(name)
    // While it is made anew: afterwards, or its start would bring it back
    await fileTurn(name, async () => {
      await this.getSandbox(name)
      if (heldSince === undefined) movingStopped(name)
      await composeStop(`${dirOf(name)}/docker-compose.yml`, heldSince).catch(async err => {
        // One beside it was being made anew (egress/renew.ts, which stops what it made since): the sandbox sleeps all the same
        if (heldSince !== undefined || (await containerRunState(name))?.running !== false) throw err
        console.warn(`[sleep] ${name}: put to sleep, although its stop ended with an error: ${err instanceof Error ? err.message : err}`)
      })
      await dropInner(name)
    })
    announceStopped(name, dirOf(name))
    // On purpose: a sandbox that never sleeps stays asleep (the session watch starts one stopped any other way)
    if (heldSince === undefined) {
      markSleptByHand(name)
      // Locked: nothing starts it from here on, and the watch removes its containers
      markAsleepNow(name)
    }
  },

  /**
   * Its stop when the whole server is stopped (pause.ts): not one on purpose, so its next start may wake it, locked or
   * not. False, and not stopped: a backup or its delete has it since, a start of it is under way, or it is not on the
   * list (any more), so that nothing would wake it.
   */
  async pauseSandbox(name: string): Promise<boolean> {
    return fileTurn(name, async () => {
      const composePath = `${dirOf(name)}/docker-compose.yml`
      // No await from here to the note of its stop: no start begins between the question and it
      if (holdOf(name) || isRemoving(name) || anyStartOf(name) || startUnderWay(composePath) || !isPaused(name)) return false
      const over = listedStops(name)
      try {
        await composeStop(composePath)
        await dropInner(name)
        announceStopped(name, dirOf(name))
        return true
      } finally { over() }
    })
  },

  /**
   * Wakes a sandbox. Asleep or in deep sleep it takes a running slot (and from deep sleep a slot): refused at
   * the owner's limit (code LIMIT), and while it is held (HeldError) or locked (LockedError). `sleep`: one of the
   * owner's running sandboxes to put to sleep first (a swap). `unlessUnderWay`: nothing while another start of it is
   * under way (that one is the wake the audit log names), nor while the whole server is being stopped.
   */
  async startSandbox(name: string, opts: { sleep?: string; unlessUnderWay?: boolean; claim?: StartClaim } = {}): Promise<StartAnswer> {
    if (opts.unlessUnderWay && (pausing() || stopOfListed(name))) return { result: 'under_way' }
    // The one start in progress (startClaim.ts), taken before the first await, unless the caller holds it. Another
    // path's start under way does not stop this one (Start answers as it always has); that one is the one named.
    const own = opts.claim ? null : claimStart(name)
    if (!own && opts.unlessUnderWay) return { result: 'under_way' }
    // Nobody asked for it by hand: as at a visit (wakeSandbox), it would only fail again
    if (opts.unlessUnderWay && startWasRefused(name)) { own?.release(); throw new Error(moveProblem(name) ?? 'Docker refused its last start, since a file or folder it mounts was not there: start it by hand once that is put right') }
    const over = own || opts.claim ? null : startBeside(name)
    try {
      const noImage = opts.unlessUnderWay ? await stillNoImage(name) : null
      if (noImage) throw noImage
      await stopOfListed(name)
      // Whoever has the claim may be taking its containers down, or making them anew: that ends first
      if (over) await fileTurn(name, async () => {})
      refuseIfRemoving(name)
      const composePath = `${dirOf(name)}/docker-compose.yml`
      // Asked before its status is: a start that ends in between would leave it not running, and nothing under way
      const comingBack = startUnderWay(composePath)
      const sandbox = await this.getSandbox(name)
      // Locked: as soon as it does not run, also before the watch has seen that (lockWatch.ts)
      const lock = sandbox.status === 'running' ? null : lockOf(name)
      // Only down for a moment (a backup, a restart, its container being made anew, a stop of the whole server), or until its containers may be started: it runs on after that
      const back = lock && !lock.asleep && (holdOf(name)?.wasRunning || isPaused(name) || isBarred(name) || comingBack || startUnderWay(composePath) || (!own && !opts.claim))
      if (lock && !back) throw new LockedError(name, lock)
      assertNotHeld(composePath)
      // Running: a stopped one of its containers (its gateway too) starts, with Envoy's file as its rules say now
      if (sandbox.status === 'running') { await assertMayStart(name); await envoyBeforeStart(name); await composeStart(composePath); return { result: 'running' } }
      const from = sandbox.status === 'deep_sleep' ? 'deep_sleep' : 'asleep'
      own?.setFrom(from)
      if (opts.sleep) {
        const other = opts.sleep === name ? null : await this.getSandbox(opts.sleep).catch(() => null)
        if (!other || other.owner !== sandbox.owner || other.status !== 'running' || holdOf(opts.sleep)) {
          throw Object.assign(new Error(`${opts.sleep} is not another running sandbox of the same owner`), { code: 'BAD_SWAP' })
        }
      }
      const { reserveWake } = await import('../quota')
      // A swap reserves first, counting the one to sleep as gone: nothing is put to sleep for a wake that would be refused
      const slot = opts.sleep ? await reserveWake(sandbox.owner, name, sandbox.status, opts.sleep) : await reserveWake(sandbox.owner, name, sandbox.status)
      if (!slot.ok) throw Object.assign(new Error(slot.refusal.message), { code: 'LIMIT', refusal: slot.refusal })
      try {
        if (opts.sleep) await this.stopSandbox(opts.sleep)
        refuseIfRemoving(name) // a delete since
        const t0 = Date.now()
        await startContainers(name, sandbox.status)
        const ms = Date.now() - t0
        markWoken(name)
        return { result: 'started', from, ms }
      } finally { slot.release() }
    } finally { own?.release(); over?.() }
  },

  /**
   * A visit's wake: answers at once, what it did or why it did nothing; the start runs on (wakeEnded waits for it).
   * Asleep (its router exists only while it runs) or in deep sleep (no containers): started, within the limits.
   */
  async wakeSandbox(name: string): Promise<WakeAnswer> {
    if (isRemoving(name) || isNobodys(name)) return { result: 'not_found' }
    // Locked and asleep: before a hold, so that the visit has no one wake it after the backup. One that runs, or ran
    // until its backup, is as any other
    const lock = lockOf(name)
    if (lock && (lock.asleep || holdOf(name)?.wasRunning === false)) return { result: 'locked' }
    const held = heldVisit(name)
    if (held) return held
    if (startInProgress(name)) { const from = startFrom(name); return { result: 'in_progress', ...(from ? { from } : {}) } }
    // Being created: the create starts it, a request meanwhile must not start it a second time
    if (isCreating(name)) return { result: 'in_progress', from: 'asleep' }
    // The whole server is being stopped: the page waits, and finds it or its server gone
    if (pausing() && sandboxDir(name)) return (await containerRunState(name))?.running ? { result: 'running', wokenAt: wokenAtOf(name) } : { result: 'in_progress', from: 'asleep' }
    // Such a stop that was cut short is being ended: it is woken after it, or by the next request
    if (stopOfListed(name)) return { result: 'in_progress', from: 'asleep' }
    // Claimed before the first await: requests arriving together, and the other paths (Start, a TCP connection, the
    // session watch), see this start and wait for it. Let go on every answer that starts nothing
    const claim = claimStart(name)!
    let slot: { release: () => void } | null = null
    let begun = false
    try {
      const live = (await listManagedContainers({ fresh: true })).find(c => c.name === name)
      if (live?.status === 'running') return { result: 'running', wokenAt: wokenAtOf(name) }
      // It would fail again, at every request of the waiting page: its owner starts it, or Purgatorium's next start
      if (startWasRefused(name)) return { result: 'refused' }
      if (await stillNoImage(name)) return { result: 'no_image' }
      const from = live ? 'asleep' as const : 'deep_sleep' as const
      claim.setFrom(from)
      const composePath = `${dirOf(name)}/docker-compose.yml`
      // Locked, and it does not run: it stays so. A settings change takes its container away for a moment: wait for that
      if (lockOf(name)) return { result: startUnderWay(composePath) ? 'in_progress' : 'locked' }
      const owner = live?.owner ?? identityOf(fs.readFileSync(composePath, 'utf8')).owner
      const { reserveWake } = await import('../quota')
      const reserved = await reserveWake(owner, name, live ? live.status : 'deep_sleep')
      if (!reserved.ok) return { result: 'limit', refusal: reserved.refusal }
      slot = reserved
      if (isRemoving(name)) return { result: 'not_found' } // a delete since
      if (lockOf(name)) return { result: 'locked' } // locked since
      const heldSince = heldVisit(name)
      if (heldSince) return heldSince
      begun = true
      const t0 = Date.now()
      wakes.set(name, startContainers(name, live ? live.status : 'deep_sleep')
        .then(() => {
          const ms = Date.now() - t0
          markWoken(name)
          console.log(`[wake] ${name} woken from ${from === 'asleep' ? 'sleep' : 'deep sleep'} by a request`)
          return { ok: true, ms }
        }, err => {
          if (!(err instanceof NoGatewayImage)) console.error(`[wake] starting ${name} failed:`, err instanceof Error ? err.message : err) // that one is said already
          return { ok: false }
        })
        // Its containers run now and count as running: the reservation is not needed while the session opens
        .finally(() => { claim.release(); reserved.release() }))
      return { result: 'started', from }
    } finally {
      if (!begun) { claim.release(); slot?.release() }
    }
  },

  /** How the start its last visit began ended, once it has. */
  async wakeEnded(name: string): Promise<{ ok: boolean; ms?: number }> {
    return await wakes.get(name) ?? { ok: false }
  },

  /** Starts a sandbox that was held, once it no longer is: past the limits, its place was kept (takesPlace in quota.ts). */
  async resumeSandbox(name: string): Promise<void> {
    // A visit meanwhile waits for this start (the backup's events name it) instead of starting it too
    const own = claimStart(name), over = own ? null : startBeside(name)
    try {
      await stopOfListed(name)
      refuseIfRemoving(name)
      await startContainers(name, (await this.getSandbox(name)).status)
      markWoken(name)
    } finally { own?.release(); over?.() }
  },

  /** 'running': it ran, and runs again; else as a start */
  async restartSandbox(name: string): Promise<StartAnswer> {
    // While it is stopped and started again, a visit waits for it instead of starting it too
    const own = claimStart(name), over = own ? null : startBeside(name)
    try { return await restartWithClaim(name, own) } finally { own?.release(); over?.() }
  },

  /**
   * Explicit delete: nothing is destroyed until the sandbox's volumes and
   * config are safely in /opt/archive. Stop (not down) first so a failed
   * archive leaves containers Sablier can still wake. Containers are found by
   * compose project label, so a sandbox without a compose file is handled
   * too.
   */
  async archiveSandbox(name: string): Promise<Removed> {
    const archiveDir = await removeOnce(name, () => inPhases(name, async () => {
      // Its backup or restore lets it go first: not only when its turn comes
      await (await import('../backup/run')).cancelBackup(name)
      resumeDone(name)
      return archiving(async () => {
        // A disk measurement's container holds the volumes: ended, and no new one starts meanwhile (isRemoving)
        await measurementDone(name)
        await fileTurn(name, async () => {}) // it was being made anew: that ends first, and none begins now
        const dir = await archive(name)
        // A start of the old one is not counted any more (a start that hung)
        clearStartClaim(name)
        wakes.delete(name)
        return dir
      })
    }))
    return { archiveDir, archived: archiveDir !== '' }
  },

  /** Removes a sandbox without an archive: one made a moment ago for a restore that failed. */
  async discardSandbox(name: string): Promise<void> {
    await removeOnce(name, () => inPhases(name, async () => {
      await measurementDone(name)
      await fileTurn(name, async () => {})
      const dir = sandboxDir(name)
      if (!dir) throw new Error(`Sandbox not found: ${name}`)
      await removeLive(name, dir, await listProjectVolumes(name))
      removeEmptyOwnerDir(dir)
      return ''
    }))
  },
}

/** For the pool too (pool/marker.ts) */
export const makeSandbox = (a: MakeArgs, beforeUp: () => Promise<void>): Promise<Made> => sandboxOps.makeSandbox(a, beforeUp)

/** A removal, recorded before it begins and announced once it is done (removals.ts); one that failed with its folder
 * still there did not happen. */
async function inPhases(name: string, remove: () => Promise<string>): Promise<string> {
  const id = beginRemoval(name, incarnationOf(name) ?? 'unknown')
  let result: string
  // Read before its folder goes; not ownerOfSandbox, which says admin when it cannot read it
  let owner: string | null = null
  try { owner = identityOf(fs.readFileSync(`${sandboxDir(name)}/docker-compose.yml`, 'utf8')).owner } catch { /* not known */ }
  // Its folder is gone: no token to push is given for it from now on. The name stays its owner's
  const gone = () => { const raw = rawNameOf(name); if (raw) nameRemoved(raw, owner); removalGone(id) }
  try { result = await remove() } catch (err) {
    if (sandboxDir(name) === null) gone()
    else removalFailed(id)
    throw err
  } finally { await dropInner(name, { streams: true }) }
  gone() // its remove takes its folder away, or throws
  forgetMove(name)
  return result
}

/** A visit to a held sandbox: it waits, and the sandbox is woken once it is no longer held. Null when it is not held. */
function heldVisit(name: string): WakeAnswer | null {
  const hold = holdOf(name)
  if (!hold) return null
  wakeAfterHold(name)
  return { result: 'held', reason: hold.reason, ...(hold.failed ? { failed: true as const } : {}) }
}

// Archiving copies every volume through Purgatorium: many at once (a class deleting its sandboxes) kept everything else
// waiting. At most 4 at a time; the others wait their turn
const archiving = concurrency(4)


async function archive(name: string): Promise<string> {
  if (!SANDBOX_NAME.test(name)) throw new Error(`Invalid sandbox name: ${name}`)
  // Only a known sandbox directory: dirOf's fallback for an unknown name could be another directory, removed below
  const dir = sandboxDir(name)
  if (!dir || !fs.existsSync(dir)) return removeLeftover(name)
  const composePath = `${dir}/docker-compose.yml`
  // In deep sleep there are no containers to read labels from: the compose file has the same ones
  const meta = (await listManagedContainers()).find(c => c.name === name) ?? deepSleepMeta(name)

  await assertOwnHolder(name)
  await stopProjectContainers(name)

  const archivedAt = new Date()
  let owner = meta?.owner
  if (!owner) { try { owner = identityOf(fs.readFileSync(composePath, 'utf8')).owner } catch { owner = 'admin' } }
  const dest = `${archiveRoot(owner)}/${name}-${archivedAt.toISOString().replace(/[:.]/g, '-')}`
  const { volumes, lost } = await volumesToArchive(name)
  await assertSystemShown(name, volumes)
  // Only Purgatorium reads an archive: it holds the sandbox's data and keys
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.mkdirSync(dest, { mode: 0o700 })
  await wholeOrGone(dest, async () => {
    fs.mkdirSync(`${dest}/volumes`)
    fs.writeFileSync(`${dest}/${UNFINISHED_FILE}`, '')
    // A project teleported into the sandbox keeps its secrets in the inner Docker's claude_secrets volume: never archived
    for (const volume of volumes) await exportVolume(volume, `${dest}/volumes/${volume}.tar.gz`, volumeExcludes(volume), holdsDiskFile(meta?.runtime, volume))
    // Regular files only, nothing the sandbox could have planted (setuid files, devices, links). Nor what would not fit a
    // sandbox put back by hand: a hold or a lock (it could not start), a half-done move behind its egress gateway (it would
    // be started), and its backups, which go once they were kept long enough
    // after the delete; nor the claude-code container's authorized_keys: deleting took the sandbox off every token's list,
    // and the container would let those keys in until a connection made the file again from claude-code-keys.json
    // nor its system folders' upper folders: the volumes' archives hold the whole folders, as the machine saw them
    copySandboxDir(dir, `${dest}/config`, ['ssh-host-keys', SYSTEM_FOLDER, LOST_FILE, HOLD_FILE, LOCK_FILE, STATE_FILE, MANIFEST_FILE, MOVE_FILE, 'inner/claude-code/authorized_keys'])
    // Its SSH host keys, so one put back by hand is the same machine to the SSH clients that knew it (their known_hosts):
    // the sandbox writes that folder, so only the key files by name, and only regular ones
    copySandboxFiles(`${dir}/ssh-host-keys`, `${dest}/config/ssh-host-keys`, HOST_KEY_FILES)
    fs.writeFileSync(`${dest}/manifest.json`, JSON.stringify({
      name,
      owner,
      template: meta?.template ?? null,
      runtime: meta?.runtime || null,
      created_at: meta?.created_at ?? null,
      archived_at: archivedAt.toISOString(),
      volumes,
      ...(lost ? { system_folders_lost: true } : {}),
      secrets_excluded: true
    }, null, 2))
  })

  let backups: BackupState | null = null
  try { backups = backupState(name) } catch (err) { console.error(`[archive] ${name}: its backups stay in the storage:`, err instanceof Error ? err.message : err) }

  // Archive is complete — only now remove the live sandbox.
  await archivedBefore(dest, async () => {
    if (usesSystemVolume(dir)) noteArchived(name, true)
    await removeLive(name, dir, lost ? await listProjectVolumes(name) : volumes)
  })
  if (backups) recordBackups(name, owner, meta?.runtime ?? '', path.basename(dest), backups)
  removeEmptyOwnerDir(dir)
  return dest
}

/**
 * Writes an archive into its new folder, which goes again when that fails: half an archive only takes up the disk. On the
 * disk before it answers: the volumes go next, and after a power cut there would be neither
 */
async function wholeOrGone(dest: string, write: () => Promise<void>): Promise<void> {
  try { await write(); await syncTree(dest) } catch (err) {
    try { fs.rmSync(dest, { recursive: true, force: true }) } catch (e) { console.error('[archive] %s is incomplete and cannot be removed:', dest, e instanceof Error ? e.message : e) }
    throw err
  }
}

/** What follows the archive: its failure says that the archive was written (for the audit log). */
async function archivedBefore(dest: string, work: () => Promise<void>): Promise<void> {
  try { await work() } catch (err) {
    console.error(`[archive] ${dest} is whole, but not all of the sandbox could be removed. Deleted again, what is left gets an archive of its own: keep both`)
    throw err instanceof Error ? Object.assign(err, { archived: true }) : err
  }
  // Left there, it only makes the final delete of this archive more careful
  try { fs.rmSync(`${dest}/${UNFINISHED_FILE}`, { force: true }) } catch (err) { console.error('[archive] %s:', dest, err instanceof Error ? err.message : err) }
}

/** A sandbox's containers, volumes and directory. */
async function removeLive(name: string, dir: string, volumes: string[]): Promise<void> {
  const composePath = `${dir}/docker-compose.yml`
  await removeHolder(name)
  if (fs.existsSync(composePath)) await composeDown(composePath)
  await removeProjectContainers(name)
  for (const volume of volumes) await removeVolume(volume)
  await removeSystemVolume(name)
  fs.rmSync(dir, { recursive: true, force: true })
  noteArchived(name, false)
  forgetSandboxDir(name)
  forgetGateways()
  // Its base, if no other sandbox uses it; a holder left behind would keep it
  void removeLeftHolders().then(() => cleanUnusedBases()).catch(err => console.error('[base] clean-up failed:', err instanceof Error ? err.message : err))
}

/** A deleted sandbox's backups are kept for BACKUP_KEEP_DELETED; an upload ahead has to go from the storage too. */
function recordBackups(name: string, owner: string, runtime: string, archive: string, { backupId, backups, aheadAt, foreign }: BackupState): void {
  if (!backups.length && !aheadAt) return
  // Brought back from another server's backups, which that server may still make: not this one's to forget
  if (foreign) { console.log(`[archive] ${name}: its backups (${backupId}) stay in the storage: they may still be the old server's`); return }
  try { recordDeleted({ backupId, name, owner, runtime, archive, deletedAt: new Date().toISOString(), backups }) } catch (err) {
    console.error(`[archive] ${name}: its backups (${backupId}) stay in the storage:`, err instanceof Error ? err.message : err)
  }
}

/**
 * A sandbox whose directory is gone but whose containers or volumes are not (a delete or a create that broke off half
 * way): its volumes are saved as an archive without a config (as orphan volumes are), then everything of it removed.
 * Empty when it had no volumes.
 */
/** The changes in its system folders are saved through its overlays only: with no file that says how to make them, they would go unsaved */
async function assertSystemShown(name: string, volumes: string[]): Promise<void> {
  if (volumes.some(v => v.startsWith(`${systemVolume(name)}_`)) || wasArchived(name) || !await hasSystemVolume(name)) return
  throw new Error(`Nothing of ${name} is saved or removed: its docker-compose.yml is gone or cannot be read, and its volume ${systemVolume(name)} holds the changes in its system folders. ${notNeeded(name)}`)
}

async function removeLeftover(name: string): Promise<string> {
  assertFoldersThere()
  const meta = (await listManagedContainers()).find(c => c.name === name)
  const volumes = await listProjectVolumes(name)
  if (!meta && !volumes.length && !await hasSystemVolume(name)) throw new Error(`Sandbox not found: ${name}`)
  await assertOwnHolder(name)
  await assertSystemShown(name, volumes)
  await stopProjectContainers(name)
  let dest = ''
  if (volumes.length) {
    const archivedAt = new Date()
    dest = `${archiveRoot(meta?.owner || 'admin')}/${name}-${archivedAt.toISOString().replace(/[:.]/g, '-')}`
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.mkdirSync(dest, { mode: 0o700 })
    await wholeOrGone(dest, async () => {
      fs.mkdirSync(`${dest}/volumes`)
      fs.writeFileSync(`${dest}/${UNFINISHED_FILE}`, '')
      for (const volume of volumes) await exportVolume(volume, `${dest}/volumes/${volume}.tar.gz`, volumeExcludes(volume), holdsDiskFile(meta?.runtime, volume))
      fs.writeFileSync(`${dest}/manifest.json`, JSON.stringify({ name, owner: meta?.owner || 'admin', leftover: true, archived_at: archivedAt.toISOString(), volumes, secrets_excluded: true }, null, 2))
    })
  }
  const remove = async () => {
    if (dest && await hasSystemVolume(name)) noteArchived(name, true)
    await removeHolder(name)
    await removeProjectContainers(name)
    for (const volume of volumes) await removeVolume(volume)
    await removeSystemVolume(name)
    noteArchived(name, false)
  }
  await (dest ? archivedBefore(dest, remove) : remove())
  return dest
}
