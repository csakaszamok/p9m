import { allGrants, nameTakenByGrant } from './appNames'
import { generateSandboxName } from './sandboxNames'
import { appsDomain } from './domains'
import { publicUrl } from './session'
import { frpsToml, newFrpsApiPassword } from './frpsApi'
import { createStepTimer } from './stepTimer'
import { startIntervalSupported, withoutStartInterval } from './healthcheckCompat'
import fs from 'fs'
import path from 'path'
import yaml from 'js-yaml'
import crypto from 'node:crypto'
import vm from 'node:vm'
import bcrypt from 'bcryptjs'
import { generateCertBundle } from './tls'
import { loadTemplate } from './templateLoader'
import { loadRuntime } from './runtimeLoader'
import { metaCapabilities, stampCapabilities } from './capabilities'
import { writePorts } from './declaredPorts'
import { appEntriesOffline, appHostsFromCompose } from './appUrls'
import { waitForTunnels } from './tunnelWait'
import { appLinks, appLinksForView, frpsDomains, rememberedApps } from './appLinks'
import { primeSablierSession, cancelSablierPrime, sablierStopDone, markWoken, markCreating, creatingDone, isCreating } from './wake'
import { writeAuthorizedKeys, createGeneratedKey } from './sandboxSsh'
import { sshKeysOf } from './sshKeys'
import { resourceDefaults, memoryForCompose, type Limits } from './resources'
import { sandboxName, rawNameOf, readLabel } from './naming'
import { sessionDurationOf, cappedSleepDefault } from './sleepSettings'
import { listManagedContainers, resolveHostSandboxesDir, execRun, justStarted, type SandboxMeta } from './docker'
import { sandboxDir, sandboxParent, listSandboxDirs, newSandboxDir, archiveRoot, ownerDirName, ownerOfCompose, sandboxesDir, forgetSandboxDir, sandboxesMounted, SANDBOX_NAME } from './sandboxPaths'
import { keepLastPrune, recreateIfSleepPruneChanged } from './sleepPrune'
import { composeUp, composeStop, composeStart, composeDown, composeUpInner, startUnderWay } from './compose'
import { concurrency } from './concurrency'
import { removeOnce, refuseIfRemoving } from './removing'
import { measurementDone, diskDefault } from './diskUsage'
import { copySandboxDir, copySandboxFiles } from './sandboxFs'
import { assertNotHeld, HeldError, holdOf, HOLD_FILE, resumeDone, wakeAfterHold } from './hold'
import { claimStart, clearStartClaim, type StartClaim } from './startClaim'
import { backupState, MANIFEST_FILE, recordDeleted, STATE_FILE, type BackupState } from './backup/state'
import { parseComposeText } from './composeCache'
import { hashPassword } from './registryAuth'
import { ownHostTaken, uiHost } from './uiHost'
import { userHost } from './userHost'
import { listProjectVolumes, exportVolume, volumeExcludes, removeVolume, stopProjectContainers, removeProjectContainers } from './project'
import { freeSubnet, subnetLock } from './sandboxSubnet'
import { LOG_ROTATION, withLogLimits } from './logMigration'
import { defaultTemplateName } from './defaultTemplate'
import { forgetSandbox } from './tokens'
import { markSleptByHand } from './sleptByHand'
import { LOCK_FILE, LockedError, lockOf, markAsleepNow } from './lock'
import { lockWatch } from './lockWatch'
import { addAuditDetail } from './audit/context'
import { applyMode, egressNet, egressPendingWhy, egressStatusSettled, forgetGateways, freeEgressIp } from './egress/gateways'
import { withGateway } from './egress/compose'
import { MOVE_FILE, writeState } from './egress/state'
import { settings as egressSettings } from './egress/settings'
import { forget as forgetSeen } from './egress/seen'
import { envoyBeforeStart } from './egress/beforeStart'
import { timedWake, forgetWakeTimes } from './wakeTimes'

// The key files sshd in a sandbox makes (foxglove's sshd-prepare.sh), private and public
const HOST_KEY_FILES = ['ed25519', 'ecdsa', 'rsa'].flatMap(t => [`ssh_host_${t}_key`, `ssh_host_${t}_key.pub`])

/** CoreDNS's config for a runtime with a dns service (Kata): everything to Docker's embedded DNS, briefly cached. */
export const COREFILE = '.:53 {\n  forward . 127.0.0.11\n  cache 5\n  errors\n}\n'

/** Behind the egress gateway: a refusal is not cached, so a name allowed a moment later resolves at the next try. */
export const GATEWAY_COREFILE = '.:53 {\n  forward . 127.0.0.11\n  cache 5 {\n    disable denial\n  }\n  errors\n}\n'

/** The sandbox's directory; for an unknown one a path that does not exist (reads then fail as before). */
const dirOf = (name: string) => sandboxDir(name) ?? `${sandboxParent(name)}/${name}`

/** Removes an owner directory its last sandbox has left. */
/** How long its create took, from its created-in file (see createSandbox); undefined when not kept. */
function createdInMs(dir: string): number | undefined {
  let text: string
  try { text = fs.readFileSync(`${dir}/created-in`, 'utf8') } catch { return undefined }
  const ms = Number(String(text).trim())
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : undefined
}

function removeEmptyOwnerDir(dir: string): void {
  const parent = path.posix.dirname(dir)
  if (path.posix.dirname(parent) !== sandboxesDir()) return
  try { if (fs.readdirSync(parent).length === 0) fs.rmdirSync(parent) } catch { /* gone or not empty */ }
}

export interface SandboxInfo extends SandboxMeta {
  ca_cert: string
  client_cert: string
  client_key: string
  /** host → compose service, for a sandbox that is not running (not sent by the API) */
  app_services?: Record<string, string>
  tunnel_urls: string[]
  /** Running, but frps or its inner Docker did not answer just now: tunnel_urls are the ones it last answered with */
  apps_stale?: true
  /** Started less than STARTING_MS ago and its apps have not all answered yet: they are on their way */
  starting?: true
  extras: Record<string, string>
  /** How long its create took (ms), up to its apps answering; none for a sandbox made before 0.18.2 */
  created_in_ms?: number
}

export interface CreateSandboxResult {
  name: string
  docker_host: string
  ca_cert: string
  client_cert: string
  client_key: string
  tunnel_urls: string[]
  registry_url: string
  registry_username: string
  registry_password: string
  extras: Record<string, string>
  /** The sandbox's generated SSH private key (SSH runtimes only); also GET /sandboxes/:name/ssh-key */
  ssh_private_key?: string
}

/** ${key} → value; a $ in a value becomes $$ so docker compose keeps it literal. */
function applyVarsText(text: string, vars: Record<string, string>): string {
  let str = text
  for (const [key, value] of Object.entries(vars)) {
    str = str.split(`\${${key}}`).join(value.replace(/\$/g, '$$$$'))
  }
  return str
}

function applyVars(composeObj: Record<string, unknown>, vars: Record<string, string>): string {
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

function removeDynamicConfig(name: string): void {
  const dir = process.env.TRAEFIK_DYNAMIC_DIR ?? '/app/traefik-dynamic'
  const file = path.join(dir, `sandbox-${name}.yml`)
  try { fs.unlinkSync(file) } catch { /* already gone */ }
}

/** Empty for a sandbox whose directory is gone (a leftover): its panel still opens, so it can be deleted. */
function readClientCerts(name: string): { ca_cert: string; client_cert: string; client_key: string } {
  const read = (f: string) => { try { return fs.readFileSync(`${dirOf(name)}/certs/${f}`, 'utf8') } catch { return '' } }
  return { ca_cert: read('server/ca.pem'), client_cert: read('client/cert.pem'), client_key: read('client/key.pem') }
}

/**
 * Sablier only puts a sandbox to sleep once it has a session, and only an HTTP request through
 * the sandbox router opens one. Opened here after every start, in the background, so a sandbox
 * nobody has opened yet still counts down and sleeps after its idle timeout.
 */
function openSleepSession(name: string): void {
  // Up to 2.5 min: the router appears only once socat is healthy (the tunnel is up), which can take a while
  primeSablierSession(name, 150).catch(() => {})
}

/** Starts a sandbox that does not run (`status`). */
async function startContainers(name: string, status: string): Promise<void> {
  const composePath = `${dirOf(name)}/docker-compose.yml`
  // Its address reaches p9m until the router is back: a waiting page, not "does not reach the sandbox"
  markWoken(name)
  // Its gateway's Envoy file as its rules say now (they may have been changed behind Purgatorium's back)
  await envoyBeforeStart(name)
  // Deep sleep removed the containers: recreate them instead of starting
  if (status === 'deep_sleep') await composeUp(composePath)
  // A SLEEP_PRUNE changed while it ran: its container is made anew from the file first (data in volumes)
  else { await keepLastPrune(name); await recreateIfSleepPruneChanged(name, composePath); await composeStart(composePath) }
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


/** Sandbox dir with a compose file but no containers = deep sleep. Template info comes from the compose labels. */
function deepSleepMeta(name: string): SandboxMeta | null {
  if (!SANDBOX_NAME.test(name)) return null
  const composePath = `${dirOf(name)}/docker-compose.yml`
  if (!fs.existsSync(composePath)) return null
  let labels: Record<string, string> = {}
  try {
    const compose = parseComposeText(fs.readFileSync(composePath, 'utf8')) as { services?: { sandbox?: { labels?: Record<string, string> } } } | null
    labels = compose?.services?.sandbox?.labels ?? {}
  } catch { /* unreadable compose: report without template info */ }
  return { name, template: readLabel(labels, 'template') ?? '', runtime: readLabel(labels, 'runtime') ?? '', compose: readLabel(labels, 'compose') === 'edited' ? 'edited' : 'template', ssh: readLabel(labels, 'ssh') === 'true', owner: readLabel(labels, 'owner') ?? 'admin', status: 'deep_sleep', container_id: '', created_at: readLabel(labels, 'created_at') ?? '', ...metaCapabilities(labels) }
}

function deepSleepingSandboxes(live: SandboxMeta[]): SandboxMeta[] {
  const liveNames = new Set(live.map(s => s.name))
  return listSandboxDirs().map(e => e.name)
    .filter(n => !liveNames.has(n))
    .map(deepSleepMeta)
    .filter((m): m is SandboxMeta => m !== null)
}

/**
 * Raw (unprefixed) names of every sandbox that currently exists, live or
 * deep-sleeping (URLs are built from the raw name), so createSandbox can check
 * a new raw name against them.
 */
function existingRawNames(containers: SandboxMeta[]): Set<string> {
  const names = new Set<string>()
  const add = (n: string) => { const raw = rawNameOf(n); if (raw) names.add(raw) }
  for (const c of containers) add(c.name)
  for (const e of listSandboxDirs()) add(e.name)
  return names
}

/**
 * Traefik's sandbox router is HostRegexp(`^${raw_name}-[a-z0-9-]+[.]domain$`),
 * and Traefik prefers the longer/more specific rule. So if raw name R is a
 * strict prefix of an existing raw name E (or vice versa) followed by '-',
 * one sandbox's router would also match the other's hosts and hijack its
 * traffic. Returns the conflicting existing raw name, or null if none.
 */
function conflictingRawName(rawName: string, existingNames: Set<string>): string | null {
  for (const e of existingNames) {
    if (e === rawName) continue
    if (rawName.startsWith(`${e}-`) || e.startsWith(`${rawName}-`)) return e
  }
  return null
}

/**
 * The apps of a sandbox that is not running, for its details and the list: only a running sandbox has a tunnel
 * to ask (a stopped one's frps host does not resolve: seconds of DNS timeout). The apps it had when it last ran,
 * or (never seen running) those of the inner compose file; opening one wakes the sandbox.
 */
function offlineApps(meta: SandboxMeta): Array<{ host: string; service: string }> {
  const innerProject = () => { try { return loadTemplate(meta.template).inner_project_name } catch { return undefined } }
  return rememberedApps(meta.name)?.map(l => ({ host: l.url, service: l.service }))
    ?? appEntriesOffline(meta.name, dirOf(meta.name), appsDomain(), innerProject)
}

/** restartSandbox, within its start claim (own: null when another start holds it). */
async function restartWithClaim(name: string, own: StartClaim | null): Promise<void> {
  refuseIfRemoving(name)
  const sandbox = await sandboxService.getSandbox(name)
  // Restarting a stopped sandbox wakes it: within the owner's limits, like any wake
  if (sandbox.status !== 'running') { await sandboxService.startSandbox(name, own ? { claim: own } : {}); return }
  assertNotHeld(`${dirOf(name)}/docker-compose.yml`) // before it is stopped
  markWoken(name) // while it restarts, its address reaches p9m: a waiting page
  await cancelSablierPrime(name)
  try { await composeStop(`${dirOf(name)}/docker-compose.yml`) } finally { sablierStopDone(name) }
  await keepLastPrune(name)
  await recreateIfSleepPruneChanged(name, `${dirOf(name)}/docker-compose.yml`)
  await envoyBeforeStart(name)
  try { await composeStart(`${dirOf(name)}/docker-compose.yml`) } catch (err) {
    if (err instanceof HeldError) wakeAfterHold(name) // held since the stop: started afterwards
    throw err
  }
  markWoken(name)
  openSleepSession(name)
}

export const sandboxService = {
  /** A free name for a new sandbox nobody named (sandboxNames.ts): no sandbox has it or conflicts with it, and it
   *  would not take one of Purgatorium's own addresses. Null when none was found. From the sandbox directories only
   *  (a directory listing): asking Docker about every container took 10-20 s on a busy server; the create checks the
   *  containers again, and a create without a name draws another one on a clash. */
  async suggestName(): Promise<string | null> {
    const rawNames = existingRawNames([])
    const grants = allGrants().map(g => g.grant)
    return generateSandboxName(raw => !rawNames.has(raw) && !conflictingRawName(raw, rawNames) && !ownHostTaken(raw) && !nameTakenByGrant(raw, grants))
  },

  /** Creates a sandbox; while it does, a request to its address waits instead of starting it (wake.ts). */
  async createSandbox(rawName: string, createInnerStack = true, idleTimeout?: string, deepSleepAfter?: string, owner = 'admin', templateName?: string, runtimeName?: string, sshKeys?: string[], limits?: Limits): Promise<CreateSandboxResult> {
    const name = sandboxName(rawName)
    // One at a time per name: a second create of the same name (another user at the same moment) passed the
    // "does it exist" check before the first made its directory, and both worked on one sandbox
    if (!markCreating(name)) throw new Error(`Sandbox already exists: ${name}`)
    const marked = true
    try {
      return await this.createSandboxUnmarked(rawName, createInnerStack, idleTimeout, deepSleepAfter, owner, templateName, runtimeName, sshKeys, limits)
    } finally {
      if (marked) creatingDone(name)
    }
  },

  async createSandboxUnmarked(rawName: string, createInnerStack = true, idleTimeout?: string, deepSleepAfter?: string, owner = 'admin', templateName?: string, runtimeName?: string, sshKeys?: string[], limits?: Limits): Promise<CreateSandboxResult> {
    // || : an empty variable (DEFAULT_TEMPLATE= in .env) means unset, as in POST /sandboxes
    const resolvedTemplateName = templateName ?? defaultTemplateName()
    const resolvedRuntimeName = runtimeName ?? await (await import('./defaultRuntime')).defaultRuntime()
    const hostAddress = process.env.HOST_ADDRESS ?? '127.0.0.1'
    const hostDomain = process.env.HOST_DOMAIN ?? 'lvh.me'
    const registryUrl = `registry.${hostDomain}`
    // The sandbox's own addresses (apps, TCP, Docker): ${host_domain} in runtimes and templates, hostDomain in a before_script
    const appDomain = appsDomain()
    const name = sandboxName(rawName)
    // One line at the end says where the time went
    const timer = createStepTimer()

    if (sandboxDir(name) !== null) throw new Error(`Sandbox already exists: ${name}`)
    if (!sandboxesMounted()) throw new Error('opt/sandboxes is not mounted from the host (see docker-compose.yml): a sandbox created now would be lost')
    const dir = newSandboxDir(owner, name)
    const existing = await listManagedContainers()
    const rawNames = existingRawNames(existing)
    // Same raw name under another prefix (SANDBOX_PREFIX changed) would share every URL.
    if (rawNames.has(rawName)) throw new Error(`Sandbox already exists: ${rawName}`)

    const conflict = conflictingRawName(rawName, rawNames)
    if (conflict) {
      throw new Error(`Sandbox name "${rawName}" conflicts with an existing sandbox: ${conflict}`)
    }
    // An app name granted to another sandbox (app-names.json) would answer for this one's addresses
    const held = nameTakenByGrant(rawName, allGrants().map(g => g.grant))
    if (held) throw new Error(`Sandbox name "${rawName}" is held by an app name granted to another sandbox: ${held}`)
    // Its router would also answer for one of Purgatorium's own addresses (a UI_HOST of console-admin.<domain>)
    const own = ownHostTaken(rawName)
    if (own) throw new Error(`Sandbox name "${rawName}" would take Purgatorium's own address ${own}`)

    // Both before anything is written: an unknown name must not leave a half-made sandbox dir behind
    const runtime = loadRuntime(resolvedRuntimeName)
    const template = loadTemplate(resolvedTemplateName)
    // Same for the SSH key store, which authorized_keys is written from below
    try { sshKeysOf(owner) } catch (err) {
      throw new Error(`SSH key store unreadable (data/ssh-keys.json): ${err instanceof Error ? err.message : err}`)
    }

    // Where opt/sandboxes is on the host, for the sandbox's bind mounts. /opt/sandboxes without HOST_SANDBOXES_DIR is
    // resolveHostSandboxesDir's "cannot tell": a sandbox mounted under a guess restarts for ever, so none is made
    const hostSandboxesDir = await resolveHostSandboxesDir()
    if (hostSandboxesDir === '/opt/sandboxes' && !process.env.HOST_SANDBOXES_DIR) {
      throw new Error("Purgatorium cannot tell where opt/sandboxes is on the host (it could not inspect its own container): set HOST_SANDBOXES_DIR in .env to its full path (e.g. /opt/p9m/opt/sandboxes), then docker compose up -d")
    }

    const services = (runtime.docker_compose.services ?? {}) as Record<string, unknown>
    const hasFrps = 'frps' in services
    // Out through an egress gateway: the firewall is on (Purgatorium is on egress-net) and the runtime says on what
    // network. Otherwise the sandbox is made as it was before the firewall. Wanted but not ready (Purgatorium's start
    // has no answer yet, or got none): waited for a while, then refused; never made without its gateway
    let egress: typeof runtime.egress | null = null
    if (runtime.egress) {
      const status = await egressStatusSettled()
      if (status === 'pending') throw new Error(egressPendingWhy())
      if (status === 'active') egress = runtime.egress
    }
    // Its own subnet (Kata: the dns service's fixed address; the gateway's /28). Asked here too, before anything is
    // written, so a full pool leaves no half-made sandbox directory; the block itself is taken under the lock below
    const needsSubnet = egress !== null || JSON.stringify(runtime.docker_compose).includes('${subnet}')
    const likely = needsSubnet ? await freeSubnet() : null
    // A full egress-net, or a runtime file the gateway cannot make safe (withGateway refuses it): refused here too
    if (egress) withGateway(structuredClone(runtime.docker_compose), name, { network: egress.network, block: likely!, egressIp: freeEgressIp(), via: egressNet().via, sandboxDir: '' })

    // <raw>-docker.<domain>: where a Docker CLI reaches this dockerd through the gateway (TLS passed through)
    timer.lap('checks')
    // A runtime that runs no Docker: no Docker certificates, daemon.json, inner folder or inner stack
    const runsDocker = runtime.capabilities?.docker !== false
    if (!runsDocker) createInnerStack = false
    const certs = runsDocker ? generateCertBundle(hostAddress, name, 2048, [`${rawName}-docker.${appDomain}`]) : null
    timer.lap('certificates')
    const createdAt = new Date().toISOString()

    // 0700: under Kata the guest writes the bound ssh-host-keys dir as host root and can chmod it, but not this
    // parent, so a setuid file it plants there stays out of reach of unprivileged host users
    fs.mkdirSync(path.dirname(dir), { recursive: true })
    fs.mkdirSync(dir, { mode: 0o700 })
    if (certs) {
      const serverCertsDir = `${dir}/certs/server`
      const clientCertsDir = `${dir}/certs/client`
      fs.mkdirSync(serverCertsDir, { recursive: true })
      fs.mkdirSync(clientCertsDir, { recursive: true })
      fs.writeFileSync(path.join(serverCertsDir, 'ca.pem'), certs.caCert)
      fs.writeFileSync(path.join(serverCertsDir, 'cert.pem'), certs.serverCert)
      fs.writeFileSync(path.join(serverCertsDir, 'key.pem'), certs.serverKey)
      fs.writeFileSync(path.join(clientCertsDir, 'cert.pem'), certs.clientCert)
      fs.writeFileSync(path.join(clientCertsDir, 'key.pem'), certs.clientKey)
      fs.writeFileSync(path.join(clientCertsDir, 'ca.pem'), certs.caCert)
    }

    fs.writeFileSync(`${dir}/instance-name`, rawName)
    // Apps from declared ports: none yet, and frpc's include file for them (the machine mounts ports/)
    if (runtime.capabilities?.apps === 'declared') writePorts(name, [], { dir, instance: rawName, domain: appDomain })
    if (runsDocker) {
      fs.mkdirSync(`${dir}/inner`, { recursive: true })
      fs.writeFileSync(`${dir}/daemon.json`, daemonJson(hostDomain, runtime.daemon_json))
    }

    const frpToken = crypto.randomBytes(16).toString('hex')
    const frpsApiPassword = newFrpsApiPassword()
    if (hasFrps) fs.writeFileSync(`${dir}/frps.toml`, frpsToml(frpToken, frpsApiPassword))
    if ('dns' in services) fs.writeFileSync(`${dir}/Corefile`, egress ? GATEWAY_COREFILE : COREFILE)
    // Its gateway could not be set up (the files, the address taken meanwhile): the half-made directory goes, or it
    // would hold the name
    const dropHalfMade = (err: unknown): never => {
      fs.rmSync(dir, { recursive: true, force: true })
      forgetSandboxDir(name)
      removeEmptyOwnerDir(dir)
      forgetGateways()
      throw err
    }
    if (egress) {
      // Its rules, then Envoy's file from them: both there before the gateway's container is made (a bind of a file
      // that is not there would be made a directory)
      try {
        writeState(name, { mode: egressSettings().newMode, baseList: true, gateway: true, entries: [] })
        await applyMode(name)
      } catch (err) { dropHalfMade(err) }
    }

    const vars: Record<string, string> = {
      name,
      raw_name: rawName,
      runtime_name: runtime.name,
      template_name: template.name,
      // p9m.compose label: "edited" on sandboxes made from a changed compose text before it was removed
      compose_source: 'template',
      created_at: createdAt,
      // ${host_users_dir}/${name} (custom runtimes) and ${sandbox_dir} both name the sandbox's own directory
      host_users_dir: `${hostSandboxesDir}/${ownerDirName(owner)}`,
      sandbox_dir: `${hostSandboxesDir}/${ownerDirName(owner)}/${name}`,
      host_domain: appDomain,
      frp_token: frpToken,
      frps_api_auth: `p9m:${frpsApiPassword}`,
      // Names the sandbox reaches through its socat (Traefik): the registry, the UI and the users' address (the UI's when off)
      registry_host: registryUrl,
      ui_host: uiHost(),
      user_host: userHost() ?? uiHost(),
      // A template's default, cut to the server's limit for a user's sandbox
      idle_timeout: sessionDurationOf(idleTimeout ?? cappedSleepDefault('idle_timeout', template.idle_timeout ?? '30m', owner)),
      deep_sleep_after: deepSleepAfter ?? cappedSleepDefault('deep_sleep_after', template.deep_sleep_after ?? '7d', owner),
      owner: JSON.stringify(owner),
      cpus: String((limits ?? resourceDefaults().limits).cpus),
      memory: memoryForCompose((limits ?? resourceDefaults().limits).memory),
      // The inner Docker's disk in MiB: only the qemu runtime uses it (VM_DOCKER_DISK_MB)
      disk_mb: String(Math.round(diskDefault().bytes / 1024 ** 2)),
      // SLEEP_PRUNE=off: the inner Docker keeps its dangling images and build cache when the sandbox stops
      sleep_prune: process.env.SLEEP_PRUNE === 'off' ? 'off' : 'on',
    }
    const registryPassword = crypto.randomBytes(16).toString('hex')
    fs.writeFileSync(`${dir}/registry.hash`, await hashPassword(registryPassword))
    timer.lap('files')

    let extras: Record<string, string> = {}
    if (createInnerStack && template.before_script) {
      extras = await runBeforeScript(template.before_script, { name, rawName, hostDomain: appDomain, scheme: publicUrl().startsWith('https://') ? 'https' : 'http' })
      Object.assign(vars, extras)
    }

    // start_interval (a router sooner) needs Docker Engine 25: taken out below it, or compose refuses the file
    // Every container's log rotated on the host (withLogLimits)
    const runtimeCompose = withLogLimits((await startIntervalSupported()) ? runtime.docker_compose : withoutStartInterval(runtime.docker_compose))
    // What the runtime provides goes with the sandbox (capabilitiesOf reads it from here)
    stampCapabilities(runtimeCompose, runtime.capabilities)
    const writeCompose = (compose = runtimeCompose) => fs.writeFileSync(`${dir}/docker-compose.yml`, applyVars(compose, vars))
    if (needsSubnet) {
      await subnetLock(async () => {
        const block = await freeSubnet()
        Object.assign(vars, block)
        if (!egress) { writeCompose(); return }
        // Its address on egress-net too: the first that no compose file names, taken before this one names it
        const gated = structuredClone(runtimeCompose)
        withGateway(gated, name, { network: egress.network, block, egressIp: freeEgressIp(), via: egressNet().via, sandboxDir: vars.sandbox_dir })
        writeCompose(gated)
        forgetGateways()
      }).catch(err => egress ? dropHalfMade(err) : Promise.reject(err))
    } else writeCompose()
    let innerText: string | undefined
    if (createInnerStack) {
      const inner = applyVars(template.compose, vars)
      fs.writeFileSync(`${dir}/inner/docker-compose.yml`, inner)
      innerText = inner
    }

    // SSH (foxglove sshd reads these): host keys survive re-creation; authorized_keys must exist as a
    // file before compose up, or Docker would create a directory in its place
    fs.mkdirSync(`${dir}/ssh-host-keys`, { recursive: true })
    if (sshKeys?.length) fs.writeFileSync(`${dir}/ssh-extra-keys`, sshKeys.map(k => `${k}\n`).join(''))
    writeAuthorizedKeys(name, owner)
    const runtimeLabels = ((runtime.docker_compose.services as Record<string, { labels?: Record<string, string> }> | undefined)?.sandbox?.labels) ?? {}
    const sshPrivateKey = String(runtimeLabels['p9m.ssh']) === 'true' ? createGeneratedKey(name, owner) : undefined

    timer.lap('prepare')
    await composeUp(`${dir}/docker-compose.yml`)
    timer.lap('compose up')

    if (createInnerStack) {
      const project = template.inner_project_name ?? 'inner'
      // docker compose runs in the sandbox (see composeUpInner)
      const tries = await composeUpInner(name, project, { exec: execRun })
      timer.lap('inner stack', tries > 1 ? `${tries} tries` : undefined)
    }

    let tunnelUrls: string[] = []
    // The apps the inner compose publishes: none without a starter stack
    const expected = !createInnerStack || innerText === undefined ? [] : appHostsFromCompose(innerText, { instance: rawName, project: template.inner_project_name ?? 'inner', domain: appDomain })
    if (hasFrps && createInnerStack) {
      // Done as soon as frps serves every app the inner compose publishes (not on fixed 3 s polls)
      tunnelUrls = await waitForTunnels(() => frpsDomains(name), expected)
      // What frpc registered, minus ports bound to 127.0.0.1 (private to the sandbox)
      if (tunnelUrls.length) { const seen = tunnelUrls; tunnelUrls = (await appLinks(name, {}, seen)).map(l => l.url) }
      timer.lap('tunnel')
    }

    fs.writeFileSync(`${dir}/extras.json`, JSON.stringify(extras))
    // Answer once its router is there (the request that opens the Sablier session goes through it): its app links
    // work then, instead of landing on the waiting page. Not there within ~10 s: the session is opened in the background.
    // With no app there is no link to wait for, and its router comes only after frpc's readiness marker has been
    // online for 15 s (socat's health check): the session is opened in the background
    if (!expected.length) openSleepSession(name)
    else if (!await primeSablierSession(name, 40, 250).catch(() => false)) openSleepSession(name)
    timer.lap('router')
    console.log(`[create] ${name} ready in ${timer.summary()}`)
    // For its Details (Created in)
    fs.writeFileSync(`${dir}/created-in`, `${timer.totalMs()}\n`)

    return {
      name,
      docker_host: '',
      ca_cert: certs?.caCert ?? '',
      client_cert: certs?.clientCert ?? '',
      client_key: certs?.clientKey ?? '',
      tunnel_urls: tunnelUrls,
      registry_url: registryUrl,
      registry_username: rawName,
      registry_password: registryPassword,
      extras,
      ...(sshPrivateKey ? { ssh_private_key: sshPrivateKey } : {}),
    }
  },

  /** The sandboxes `only` lets through (all without it), each with its app links: the running ones are asked, so
   * filter here, not afterwards (a user's list asks their own sandboxes, not every one on the server). */
  async listSandboxes(only: (meta: SandboxMeta) => boolean = () => true): Promise<Array<SandboxMeta & { tunnel_urls: string[]; apps_stale?: true; starting?: true }>> {
    const live = await listManagedContainers()
    const running = await Promise.all(
      live.filter(only).map(async meta => {
        if (!fs.existsSync(`${dirOf(meta.name)}/frps.toml`)) return { ...meta, tunnel_urls: [] }
        if (meta.status !== 'running') return { ...meta, tunnel_urls: offlineApps(meta).map(e => e.host) }
        const [{ links, stale }, starting] = await Promise.all([appLinksForView(meta.name), justStarted(meta.name)])
        return { ...meta, tunnel_urls: links.map(l => l.url), ...(stale ? { apps_stale: true as const } : {}), ...(starting ? { starting: true as const } : {}) }
      })
    )
    const all = [...running, ...deepSleepingSandboxes(live).filter(only).map(meta => ({ ...meta, tunnel_urls: fs.existsSync(`${dirOf(meta.name)}/frps.toml`) ? offlineApps(meta).map(e => e.host) : [] }))]
    // Being created: its directory comes before its containers (deep sleep), its containers before they run (asleep)
    return all.map(s => isCreating(s.name) ? { ...s, status: 'creating' } : s)
  },

  /** Every sandbox with its state and owner, without asking the running ones for their apps (as listSandboxes does):
   * what counting for the quota needs, cheap however many sandboxes run. */
  async listSandboxStates(): Promise<SandboxMeta[]> {
    const live = await listManagedContainers()
    return [...live, ...deepSleepingSandboxes(live)].map(s => isCreating(s.name) ? { ...s, status: 'creating' } : s)
  },

  async getSandbox(name: string): Promise<SandboxInfo> {
    const containers = await listManagedContainers()
    const meta = containers.find(c => c.name === name) ?? deepSleepMeta(name)
    if (!meta) throw new Error(`Sandbox not found: ${name}`)
    const certs = readClientCerts(name)
    const hasFrps = fs.existsSync(`${dirOf(name)}/frps.toml`)
    const offline = hasFrps && meta.status !== 'running' ? offlineApps(meta) : []
    const view = hasFrps && meta.status === 'running' ? await appLinksForView(name) : null
    const starting = meta.status === 'running' && await justStarted(name)
    const tunnel_urls = !hasFrps ? []
      : view ? view.links.map(l => l.url)
      : offline.map(e => e.host)
    const extras = fs.existsSync(`${dirOf(name)}/extras.json`)
      ? JSON.parse(fs.readFileSync(`${dirOf(name)}/extras.json`, 'utf8')) as Record<string, string>
      : {}
    const createdIn = createdInMs(dirOf(name))
    return { ...meta, ...certs, tunnel_urls, ...(view?.stale ? { apps_stale: true as const } : {}), ...(starting ? { starting: true as const } : {}), extras, ...(createdIn !== undefined ? { created_in_ms: createdIn } : {}), ...(offline.length ? { app_services: Object.fromEntries(offline.map(e => [e.host, e.service])) } : {}) }
  },

  async refreshStatus(name: string): Promise<SandboxInfo> {
    return this.getSandbox(name)
  },

  /** heldSince: the stop of the hold of that time, not one on purpose: it does nothing once that is over. */
  async stopSandbox(name: string, heldSince?: string): Promise<void> {
    if (heldSince === undefined) resumeDone(name)
    await this.getSandbox(name)
    // The session probe of its last start must not reach its router once it is stopped: Sablier would start it again
    await cancelSablierPrime(name)
    try {
      await composeStop(`${dirOf(name)}/docker-compose.yml`, heldSince)
      // On purpose: a sandbox that never sleeps stays asleep (the session watch starts one stopped any other way)
      if (heldSince === undefined) {
        markSleptByHand(name)
        // Locked: nothing starts it from here on, and the watch removes its containers
        markAsleepNow(name)
      }
      removeDynamicConfig(name)
    } finally { sablierStopDone(name) }
    if (heldSince === undefined) void lockWatch.look(name)
  },

  /**
   * Wakes a sandbox. Asleep or in deep sleep it takes a running slot (and from deep sleep a slot): refused at
   * the owner's limit (code LIMIT), and while it is held (HeldError) or locked (LockedError). `sleep`: one of the
   * owner's running sandboxes to put to sleep first (a swap).
   */
  async startSandbox(name: string, opts: { sleep?: string; claim?: StartClaim } = {}): Promise<'started' | 'running'> {
    // The one start in progress (startClaim.ts), taken before the first await, unless the caller holds it. Another
    // path's start under way does not stop this one (Start answers as it always has); that one is the one named.
    const own = opts.claim ? null : claimStart(name)
    try {
      refuseIfRemoving(name)
      const sandbox = await this.getSandbox(name)
      const composePath = `${dirOf(name)}/docker-compose.yml`
      // Locked: as soon as it does not run, also before the watch has seen that (lockWatch.ts)
      const lock = sandbox.status === 'running' ? null : lockOf(name)
      // Only down for a moment (a backup, a restart, its container being made anew): it runs on after that
      const back = lock && !lock.asleep && (holdOf(name)?.wasRunning || startUnderWay(composePath) || (!own && !opts.claim))
      if (lock && !back) throw new LockedError(name, lock)
      assertNotHeld(composePath)
      // Running: a stopped one of its containers (its gateway too) starts, with Envoy's file as its rules say now
      if (sandbox.status === 'running') { await envoyBeforeStart(name); await composeStart(composePath); openSleepSession(name); return 'running' }
      own?.setFrom(sandbox.status === 'deep_sleep' ? 'deep_sleep' : 'asleep')
      if (opts.sleep) {
        const other = opts.sleep === name ? null : await this.getSandbox(opts.sleep).catch(() => null)
        if (!other || other.owner !== sandbox.owner || other.status !== 'running' || holdOf(opts.sleep)) {
          throw Object.assign(new Error(`${opts.sleep} is not another running sandbox of the same owner`), { code: 'BAD_SWAP' })
        }
      }
      const { reserveWake } = await import('./quota')
      // A swap reserves first, counting the one to sleep as gone: nothing is put to sleep for a wake that would be refused
      const slot = opts.sleep ? await reserveWake(sandbox.owner, name, sandbox.status, opts.sleep) : await reserveWake(sandbox.owner, name, sandbox.status)
      if (!slot.ok) throw Object.assign(new Error(slot.refusal.message), { code: 'LIMIT', refusal: slot.refusal })
      try {
        if (opts.sleep) await this.stopSandbox(opts.sleep)
        refuseIfRemoving(name) // a delete since
        await timedWake(name, sandbox.status === 'deep_sleep' ? 'deep_sleep' : 'sleep', () => startContainers(name, sandbox.status))
      } finally { slot.release() }
      markWoken(name)
      openSleepSession(name)
      return 'started'
    } finally { own?.release() }
  },

  /** Starts a sandbox that was held, once it no longer is: past the limits, its place was kept (takesPlace in quota.ts). */
  async resumeSandbox(name: string): Promise<void> {
    // A visit meanwhile waits for this start (the backup's events name it) instead of starting it too
    const own = claimStart(name)
    try {
      refuseIfRemoving(name)
      await startContainers(name, (await this.getSandbox(name)).status)
      markWoken(name)
      openSleepSession(name)
    } finally { own?.release() }
  },

  async restartSandbox(name: string): Promise<void> {
    // While it is stopped and started again, a visit waits for it instead of starting it too
    const own = claimStart(name)
    try { await restartWithClaim(name, own) } finally { own?.release() }
  },

  /**
   * Explicit delete: nothing is destroyed until the sandbox's volumes and
   * config are safely in /opt/archive. Stop (not down) first so a failed
   * archive leaves containers Sablier can still wake. Containers are found by
   * compose project label, so a sandbox without a compose file is handled
   * too. Returns the archive dir.
   */
  async archiveSandbox(name: string): Promise<string> {
    return removeOnce(name, async () => {
      // Its backup or restore lets it go first: not only when its turn comes
      await (await import('./backup/run')).cancelBackup(name)
      resumeDone(name)
      return archiving(async () => {
        // Its container holds the volumes; no new one starts meanwhile (isRemoving)
        await measurementDone(name)
        // As in stopSandbox: a session probe that reaches its router once it is stopped would start it again
        await cancelSablierPrime(name)
        let dir: string
        try { dir = await archive(name) } finally { sablierStopDone(name) }
        // A creator token's list lets go of it: a new sandbox of the same name is not theirs
        forgetQuietly(name)
        // Nor is a start of the old one still counted (a start that hung)
        clearStartClaim(name)
        return dir
      })
    })
  },

  /** Removes a sandbox without an archive: one made a moment ago for a restore that failed. */
  async discardSandbox(name: string): Promise<void> {
    await removeOnce(name, async () => {
      await measurementDone(name)
      const dir = sandboxDir(name)
      if (!dir) throw new Error(`Sandbox not found: ${name}`)
      await removeLive(name, dir, await listProjectVolumes(name))
      removeEmptyOwnerDir(dir)
      removeDynamicConfig(name)
      forgetQuietly(name)
      return ''
    })
  },
}

/** The sandbox is already gone: an unreadable token file must not turn that into an error */
function forgetQuietly(name: string): void {
  try { forgetSandbox(name) } catch (err) { console.error('[sandbox] token list not updated:', err instanceof Error ? err.message : err) }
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

  await stopProjectContainers(name)

  const archivedAt = new Date()
  let owner = meta?.owner
  if (!owner) { try { owner = ownerOfCompose(fs.readFileSync(composePath, 'utf8')) } catch { owner = 'admin' } }
  const dest = `${archiveRoot(owner)}/${name}-${archivedAt.toISOString().replace(/[:.]/g, '-')}`
  const volumes = await listProjectVolumes(name)
  // Only Purgatorium reads an archive: it holds the sandbox's data and keys
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.mkdirSync(dest, { mode: 0o700 })
  fs.mkdirSync(`${dest}/volumes`)
  // A project teleported into the sandbox keeps its secrets in the inner Docker's claude_secrets volume: never archived
  for (const volume of volumes) await exportVolume(volume, `${dest}/volumes/${volume}.tar.gz`, volumeExcludes(volume))
  // Regular files only, nothing the sandbox could have planted (setuid files, devices, links). Nor what would not fit a
  // sandbox put back by hand: a hold or a lock (it could not start), a half-done move behind its egress gateway (it would
  // be started), and its backups, which go once they were kept long enough
  // after the delete; nor the claude-code container's authorized_keys: deleting took the sandbox off every token's list,
  // and the container would let those keys in until a connection made the file again from claude-code-keys.json
  copySandboxDir(dir, `${dest}/config`, ['ssh-host-keys', HOLD_FILE, LOCK_FILE, STATE_FILE, MANIFEST_FILE, MOVE_FILE, 'inner/claude-code/authorized_keys'])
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
    secrets_excluded: true
  }, null, 2))
  // The request's sandbox.delete event: the archive is written (this runs in that request's call)
  addAuditDetail({ archived: true })

  let backups: BackupState | null = null
  try { backups = backupState(name) } catch (err) { console.error(`[archive] ${name}: its backups stay in the storage:`, err instanceof Error ? err.message : err) }

  // Archive is complete — only now remove the live sandbox.
  await removeLive(name, dir, volumes)
  if (backups) recordBackups(name, owner, meta?.runtime ?? '', backups)
  removeEmptyOwnerDir(dir)
  removeDynamicConfig(name)
  return dest
}

/** A sandbox's containers, volumes and directory. */
async function removeLive(name: string, dir: string, volumes: string[]): Promise<void> {
  const composePath = `${dir}/docker-compose.yml`
  if (fs.existsSync(composePath)) await composeDown(composePath)
  await removeProjectContainers(name)
  for (const volume of volumes) await removeVolume(volume)
  fs.rmSync(dir, { recursive: true, force: true })
  forgetSandboxDir(name)
  // After its directory: a note of its gateway's arriving meanwhile would otherwise keep what it saw
  forgetSeen(name)
  forgetWakeTimes(name)
  forgetGateways()
}

/** A deleted sandbox's backups are kept for BACKUP_KEEP_DELETED; an upload ahead has to go from the storage too. */
function recordBackups(name: string, owner: string, runtime: string, { backupId, backups, aheadAt, foreign }: BackupState): void {
  if (!backups.length && !aheadAt) return
  // Brought back from another server's backups, which that server may still make: not this one's to forget
  if (foreign) { console.log(`[archive] ${name}: its backups (${backupId}) stay in the storage: they may still be the old server's`); return }
  try { recordDeleted({ backupId, name, owner, runtime, deletedAt: new Date().toISOString(), backups }) } catch (err) {
    console.error(`[archive] ${name}: its backups (${backupId}) stay in the storage:`, err instanceof Error ? err.message : err)
  }
}

/**
 * A sandbox whose directory is gone but whose containers or volumes are not (a delete or a create that broke off half
 * way): its volumes are saved as an archive without a config (as orphan volumes are), then everything of it removed.
 * Empty when it had no volumes.
 */
async function removeLeftover(name: string): Promise<string> {
  const meta = (await listManagedContainers()).find(c => c.name === name)
  const volumes = await listProjectVolumes(name)
  if (!meta && !volumes.length) throw new Error(`Sandbox not found: ${name}`)
  await stopProjectContainers(name)
  let dest = ''
  if (volumes.length) {
    const archivedAt = new Date()
    dest = `${archiveRoot(meta?.owner || 'admin')}/${name}-${archivedAt.toISOString().replace(/[:.]/g, '-')}`
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.mkdirSync(dest, { mode: 0o700 })
    fs.mkdirSync(`${dest}/volumes`)
    for (const volume of volumes) await exportVolume(volume, `${dest}/volumes/${volume}.tar.gz`)
    fs.writeFileSync(`${dest}/manifest.json`, JSON.stringify({ name, owner: meta?.owner || 'admin', leftover: true, archived_at: archivedAt.toISOString(), volumes }, null, 2))
    addAuditDetail({ archived: true })
  }
  await removeProjectContainers(name)
  for (const volume of volumes) await removeVolume(volume)
  removeDynamicConfig(name)
  forgetSeen(name)
  return dest
}
