/**
 * What Purgatorium itself may ask of Docker (docs/security.md). Everything here is an allowlist: a call, a query
 * parameter or a field that is not named does not pass. What Purgatorium may create is read field by field, and the
 * filter sends Docker its own writing of what it read, never the bytes it received (Docker's JSON reader takes
 * "hostconfig" for "HostConfig" and merges a key given twice).
 *
 * A field nobody listed: dropped when empty (Docker's default then applies, which is what an ordinary container
 * gets), refused when it holds anything.
 *
 * Only Node's standard library: this runs in the docker-filter container, beside the Docker socket.
 */
import { DROPPED_READ, EGRESS_IMAGE, gatewayCommand } from '../egress/image'
import { IMAGE_REF } from './imageRef'
import { CLONE_IMAGE, helperImageAllowed, OWN_IMAGE_KINDS, pullAllowed, RESTIC_IMAGE, sandboxImageAllowed, type RuntimeService } from './images'
import { hostPath, narrowerRoot, ownFolderHit, rootsBeside, wayBelow, type OwnFolder } from './ownFolders'
import { isEmpty, isObj, PROJECT, Refused, SERVICE, type Labels, type Obj } from './refused'
import { ALIAS_RULE, checkRoutingLabels, checkTraefikEndpoint, traefikAliases } from './sandboxLabels'
import { checkSandboxShape } from './sandboxShape'
import { backupMountProblem, HOST_FOLDER_RULE, hostFolderOf, OLD_SYSTEM_RULE, oldSystemOf, subpathProblem } from './subpaths'
import {
  BASE_USED_RULE, folderOf as volumeFolderOf, HOLDER, HOLDER_RULE, holderMountsProblem, holderName, HOLDS, mayBeSystem, NO_NETWORK, overlayProblem, SYSTEM_HELPERS, SYSTEM_NAME_RULE, SYSTEM_RULE, systemMountProblem,
  systemVolumeOf, type SystemVolume, type Volume,
} from './systemVolumes'
import { BASE_LABEL, baseKeyOf, hostRootVolume, isBaseName, isOwnVolume, sandboxesVolume, SYSTEM_LABEL, systemVolume } from './volumeNames'
import { helperUser, isHelperCommand, isHelperEnv, isHelperTarget, REPOSITORY_FOLDER, RUNTIME_TARGETS, SSH_TARGET } from '../helperCommands'

export { CLONE_IMAGE, DROPPED_READ, gatewayCommand, hostPath, Refused, RESTIC_IMAGE, type Labels }

/** What the rules must know about the host; services/dockerFilter/p9mHost.ts answers from Docker and the folder. */
export interface Host {
  /** The compose project docker-filter itself runs in (Purgatorium's own stack). */
  ownProject(): Promise<string>
  /** SANDBOX_PREFIX with its -: what every sandbox's compose project begins with. */
  sandboxPrefix: string
  /** opt/sandboxes as Purgatorium's compose sees it (the working directory compose writes on its containers). */
  sandboxesDir: string
  /** The host's path of opt/sandboxes; null when it cannot be told (no bind from it passes then). */
  hostSandboxesDir(): Promise<string | null>
  /** Purgatorium's own addresses (services/uiHost.ts), which no sandbox's router may take. */
  ownHosts: string[]
  /** HOST_MOUNT_ROOTS, cleaned; never "/". */
  mountRoots: string[]
  /** The host folders with Purgatorium's own files (ownFolders.ts), none of which a mount root opens. */
  ownFolders(): Promise<OwnFolder[]>
  /** BACKUP_REPOSITORY when it is a folder on the host. */
  backupFolder: string | null
  /** The host's path of ./backup/ssh; null when it cannot be told. */
  backupSshDir(): Promise<string | null>
  /** The runtimes' own binaries (sysbox-runc, Kata's shim), as Docker reports them, and the usual places. */
  runtimeBinaries(): Promise<string[]>
  /** SANDBOX_SUBNET_POOL. */
  subnetPool: string
  /** The filter's own image, from its own inspect; it is the executor's too. */
  ownImageId(): Promise<string>
  /** The image of p9m-executor's container: another than the filter's while only one of them was made anew. Null: none. */
  executorImageId(): Promise<string | null>
  /** The runtimes' images, read once at the start. */
  runtimeImages: string[]
  /** The same files' services, each with its image and OCI runtime. */
  runtimeServices: RuntimeService[]
  /** The seccomp profile of the helpers with SYS_ADMIN as JSON.stringify writes it, read once at the start. Null: not there. */
  sysAdminProfile: string | null
  /** The images the containers of this project were made on, as they were named. */
  projectImages(project: string): Promise<string[]>
  /** A compose project that is a sandbox of this Purgatorium: not the own stack, no foreign container in it. */
  isSandboxProject(project: string): Promise<boolean>
  /** A volume as Docker describes it now; its driver's options null: none. */
  volume(name: string): Promise<Volume | null>
  /** Whether some overlay volume names a folder below this one of the host. */
  overlayOn(folder: string): Promise<boolean>
  /** Every container, running or not, that mounts this volume: its labels and its image's name (its id once the name is another image's). */
  volumeUsers(name: string): Promise<{ labels: Labels; image: unknown }[]>
  /** A look at one of the filter's own volumes (ownVolumes.ts): the rule a container that mounts it now would break; null: it is as it should be. */
  ownVolumeProblem(name: string): Promise<string | null>
  network(nameOrId: string): Promise<{ id: string; name: string; labels: Labels } | null>
}

/** Host.ownVolumeProblem for one create: each volume is looked at once, however many mounts name it */
type OwnVolumeLook = Host['ownVolumeProblem']

export const RESTIC_CACHE = 'p9m-restic-cache'
export const TRAEFIK_NET = 'traefik-net'
/** services/registryGc.ts: the one command Purgatorium runs in its own stack. */
export const REGISTRY_GC = ['registry', 'garbage-collect', '--delete-untagged', '/etc/docker/registry/config.yml']
/** The network of the sandboxes' egress gateways and Purgatorium, made by Purgatorium's own docker-compose.yml. */
export const EGRESS_NETWORK = 'egress-net'
/** The volumes and networks of Purgatorium's own docker-compose.yml, as named there (a test holds the two together) */
export const STACK_NAMES: readonly string[] = [
  'registry_data', 'sablier_data', 'registry_cache_data', 'registry_cache_ghcr_data', 'sablier_themes', 'sablier_plugin', 'registry_conf',
  'docker_filter_traefik', 'docker_filter_sablier', 'docker_filter_executor', 'p9m_executor', 'p9m_web', 'p9m_certs', 'p9m_login', 'p9m_login_scripts', 'p9m_login_key', 'p9m_login_invites', 'p9m_login_gateway',
  'p9m_inner_ops', 'p9m_inner_carry', 'p9m_gateway', 'p9m_keys', 'p9m_keys_store', 'p9m_keys_master', 'p9m_registry_key', 'p9m_registry_cert', 'p9m_quota',
  'default', TRAEFIK_NET, 'sablier-net', 'login-net', 'invite-net', 'gateway-net', EGRESS_NETWORK,
]

const WORKING_DIR = 'com.docker.compose.project.working_dir'
const HELPER = 'p9m.helper'
/** The helpers that may have SYS_ADMIN, each on its own image, and only with the seccomp profile of Host.sysAdminProfile */
const SYS_ADMIN_HELPERS: Record<string, string> = { restic: RESTIC_IMAGE, clone: CLONE_IMAGE, 'system-move': CLONE_IMAGE }

const inside = (p: string, dir: string) => p.startsWith(`${dir}/`)
const atOrInside = (p: string, dir: string) => p === dir || inside(p, dir)

/** `source:target[:options]` of HostConfig.Binds; the source may be a Windows drive path (C:/x or C:\x). */
export function parseBind(bind: unknown): { source: string; target: string; options: string[] } | null {
  if (typeof bind !== 'string') return null
  const m = /^((?:[A-Za-z]:[\\/])?[^:]*):((?:[A-Za-z]:[\\/])?[^:]*)(?::([^:]*))?$/.exec(bind)
  if (!m || !m[1] || !m[2]) return null
  return { source: m[1], target: m[2], options: m[3] === undefined || m[3] === '' ? [] : m[3].split(',') }
}

/** The source of a bind is a path of the host, else a volume's name */
export const isPath = (source: string) => /^([A-Za-z]:)?[\\/]/.test(source)

// ---------------------------------------------------------------------------------------------------------------------
// Whose is it
// ---------------------------------------------------------------------------------------------------------------------

export type Places = Pick<Host, 'ownProject' | 'sandboxPrefix' | 'sandboxesDir' | 'hostSandboxesDir'>

/**
 * Where below the sandboxes folder compose says a container's project lives (<owner>/<name>); null: not there. Under
 * the host's path too: a sandbox the admin brought up by hand on the host (docs/archive.md said so before 0.26.0). Only
 * someone with the host's own Docker makes such a container, a create of Purgatorium's is refused (labelsOf); and that
 * path is from the filter's own mount or its environment, neither of which Purgatorium can change.
 */
export async function folderOf(labels: Labels, host: Places): Promise<string | null> {
  const dir = hostPath(labels[WORKING_DIR])
  if (!dir) return null
  if (inside(dir, host.sandboxesDir)) return dir.slice(host.sandboxesDir.length + 1)
  const sandboxes = await host.hostSandboxesDir()
  return sandboxes === null ? null : wayBelow(dir, sandboxes)
}

/** A container of a sandbox (by its project's name, and where compose says it lives) or one of Purgatorium's helpers. */
export async function containerIsOurs(labels: Labels, host: Places): Promise<boolean> {
  const project = labels[PROJECT]
  if (project === undefined) return typeof labels[HELPER] === 'string'
  return project.startsWith(host.sandboxPrefix) && project !== await host.ownProject() && await folderOf(labels, host) !== null
}

/** What the rule for Sablier's calls needs of the host */
export interface SablierHost extends Places, Pick<Host, 'mountRoots' | 'ownFolders' | 'volume'> {
  /** Whether the sandbox with this folder (its way below the sandboxes folder) is locked and was seen asleep: nothing starts it then. */
  sealed(folder: string): boolean
}

/** What Sablier may start, stop and wait for: a sandbox's container, by where compose says it lives. volumes: those it has. Throws Refused. */
export async function checkSablierTarget(labels: Labels, volumes: unknown[], start: boolean, host: SablierHost): Promise<void> {
  if (labels[PROJECT] === undefined || labels[HELPER] !== undefined || !await containerIsOurs(labels, host)) throw new Refused('whose', 'container')
  const folder = start ? await folderOf(labels, host) : null
  if (folder !== null && host.sealed(folder)) throw new Refused('locked', 'container')
  if (start) await checkStart(volumes, host)
}

export async function inOwnStack(labels: Labels, host: Host): Promise<boolean> {
  return labels[PROJECT] !== undefined && labels[PROJECT] === await host.ownProject()
}

const ANONYMOUS = /^[0-9a-f]{64}$/

export async function volumeIsOurs(name: string, labels: Labels, host: Host): Promise<boolean> {
  if (name === RESTIC_CACHE) return true
  // The filter's own, whatever its labels say
  if (isOwnVolume(name, await host.ownProject())) return false
  if (labels[PROJECT] !== undefined) return host.isSandboxProject(labels[PROJECT])
  // Looked at and removed; who mounts it is systemVolumes.ts's to say
  if (systemVolumeOf(name, labels, await host.ownProject())?.kind === 'base') return true
  // An anonymous volume has no label saying whose it is, and any image with a VOLUME line makes one, for anyone on the
  // host: ours is one that containers of ours hold, and nobody else's (compose names it when it recreates a container,
  // while the old container is still there). One the egress gateway holds is no one else's to mount: whoever wrote in
  // it would change what the gateway runs with its rights
  if (!ANONYMOUS.test(name)) return false
  const users = await host.volumeUsers(name)
  if (!users.length) return false
  for (const user of users) if (isGateway(user.labels, user.image) || !await containerIsOurs(user.labels, host)) return false
  return true
}

export async function networkIsOurs(labels: Labels, host: Host): Promise<boolean> {
  return labels[PROJECT] !== undefined && host.isSandboxProject(labels[PROJECT])
}

/** egress-net: by its name, and Purgatorium's own stack's (a network of that name made by anyone else is not it). */
export async function isEgressNet(network: { name: string; labels: Labels }, host: Host): Promise<boolean> {
  return network.name === EGRESS_NETWORK && inOwnStack(network.labels, host)
}

/**
 * A sandbox's egress gateway: a container of a sandbox's project (never a helper) on exactly this image. Whose the
 * project is, it does not check: labelsOf (a create) or containerIsOurs (a container Docker has) runs first.
 */
export const isGateway = (labels: Labels, image: unknown): boolean => labels[PROJECT] !== undefined && image === EGRESS_IMAGE

/** egress-net holds the gateways only; a gateway is made on egress-net and its own sandbox's networks, nowhere else. */
export const gatewayMayJoin = (gateway: boolean, egress: boolean, network: Labels, container: Labels): boolean =>
  gateway ? egress || (network[PROJECT] !== undefined && network[PROJECT] === container[PROJECT]) : !egress

// Whose the container is, these do not check: containerIsOurs runs first. One labelled as both a sandbox's and a
// helper is neither to them.

/** Commands run in the sandbox itself, never in the containers beside it (frps, socat, dns) nor in a helper. */
export const mayExec = (labels: Labels): boolean =>
  labels[PROJECT] !== undefined && labels[SERVICE] === 'sandbox' && labels[HELPER] === undefined

/**
 * Where only the gateway's own commands run (checkGatewayExec): by its service too, since a gateway of an earlier
 * release has an older image until it is made anew.
 */
export const takesGatewayCommands = (labels: Labels, image: unknown): boolean =>
  isGateway(labels, image) || (labels[PROJECT] !== undefined && labels[SERVICE] === 'egress')

/**
 * Only `docker run` attaches, and Purgatorium runs its helpers with it. The same for a kill: `docker run` passes on the
 * signal that ends it early (a helper that takes too long), then waits for the container to end.
 */
export const mayAttach = (labels: Labels): boolean => !!labels[HELPER] && labels[PROJECT] === undefined

/** Compose's name for a container it makes in another's place: the old one's short id, then the name */
export const REPLACING = /^[0-9a-f]{12}_/

/**
 * A project's container has its own name, as compose gives it, or that name behind the old one's short id while compose
 * makes it anew (created so, then renamed). Its own: the runtimes' container_name (the project for the sandbox,
 * <project>-<service> beside it), or compose's <project>-<service>-1 where a runtime sets none.
 */
export function mayRename(labels: Labels, name: string): boolean {
  const project = labels[PROJECT], service = labels[SERVICE]
  if (project === undefined || !service) return false
  const own = [`${project}-${service}`, `${project}-${service}-1`, ...(service === 'sandbox' ? [project] : [])]
  return own.includes(name.replace(REPLACING, '')) || own.includes(name)
}

/** The one helper Purgatorium names, to stop it by that name (services/backup/restic.ts) */
const RESTIC_NAME = /^p9m-restic-[0-9a-f]{12}$/

/** names: every `name` of the create's query. A helper has none, or restic's: Docker makes one up. */
export function mayCreateAs(labels: Labels, names: string[]): boolean {
  if (labels[PROJECT] !== undefined) return names.length === 1 && mayRename(labels, names[0])
  if (labels[HELPER] === HOLDER) return labels[HOLDS] !== undefined && names.length === 1 && names[0] === holderName(labels[HOLDS])
  return names.length === 0 || (names.length === 1 && labels[HELPER] === 'restic' && RESTIC_NAME.test(names[0]))
}

/**
 * Below Docker Engine 25 (API 1.44) compose makes a container on its first network and connects it to the others after:
 * frps and socat, on their sandbox's network and traefik-net. Never a gateway (it needs both at its create), and
 * nothing to egress-net. Nothing is ever disconnected.
 */
export const mayConnect = (labels: Labels, image: unknown, network: { name: string; labels: Labels }): boolean =>
  labels[PROJECT] !== undefined && labels[HELPER] === undefined && !takesGatewayCommands(labels, image) &&
  (network.name === TRAEFIK_NET ? traefikAliases(labels) !== null : network.labels[PROJECT] === labels[PROJECT])

// ---------------------------------------------------------------------------------------------------------------------
// Reading an object field by field
// ---------------------------------------------------------------------------------------------------------------------

/** What a listed field becomes: the value to send on, or undefined to leave it out. Throws Refused. */
type Field = (value: unknown, at: string) => unknown | Promise<unknown>
type Spec = Record<string, Field>

/**
 * A value, or a list of values, as it came: a text, a number, true or false. Never an object, whose keys Docker reads in
 * any case: a spelling the rules do not look at would pass. What may hold one is read with object, listOf or mapOf.
 */
const plain: Field = (v, at) => {
  if (isObj(v) && isEmpty(v)) return undefined
  if ((Array.isArray(v) ? v : [v]).some(x => typeof x === 'object' && x !== null)) throw new Refused('shape', at)
  return v
}
/** Names of the asker's own choosing (Docker reads them as they are), each with a text */
const texts: Field = (v, at) => {
  if (isEmpty(v)) return undefined
  if (!isObj(v)) throw new Refused('shape', at)
  for (const [key, x] of Object.entries(v)) if (typeof x !== 'string') throw new Refused('shape', `${at}.${key}`)
  return v
}
const empty: Field = (v, at) => { if (!isEmpty(v)) throw new Refused('not allowed', at); return undefined }
const oneOf = (...allowed: unknown[]): Field => (v, at) => {
  if (isEmpty(v)) return undefined
  if (!allowed.includes(v)) throw new Refused('value', at)
  return v
}
const object = (spec: Spec): Field => async (v, at) => (isEmpty(v) ? undefined : read(v, spec, at))
const listOf = (spec: Spec): Field => async (v, at) => {
  if (isEmpty(v)) return undefined
  if (!Array.isArray(v)) throw new Refused('shape', at)
  const out: unknown[] = []
  for (const [i, item] of v.entries()) out.push(await read(item, spec, `${at}[${i}]`))
  return out
}
const mapOf = (spec: Spec): Field => async (v, at) => {
  if (isEmpty(v)) return undefined
  if (!isObj(v)) throw new Refused('shape', at)
  const out: Obj = {}
  for (const [key, item] of Object.entries(v)) out[key] = (await read(item, spec, `${at}.${key}`)) ?? {}
  return out
}

/** Such names with nothing to them ({"80/tcp": {}}) */
const names: Field = (v, at) => {
  if (isEmpty(v)) return undefined
  if (!isObj(v) || Object.values(v).some(x => !isEmpty(x))) throw new Refused('shape', at)
  return v
}

/** The listed fields as their Field says; any other: left out when empty, refused otherwise. */
async function read(value: unknown, spec: Spec, at: string): Promise<Obj> {
  if (!isObj(value)) throw new Refused('shape', at || 'body')
  const out: Obj = {}
  for (const [key, v] of Object.entries(value)) {
    const where = at ? `${at}.${key}` : key
    const field = Object.prototype.hasOwnProperty.call(spec, key) ? spec[key] : empty
    const kept = await field(v, where)
    if (kept !== undefined) out[key] = kept
  }
  return out
}

// ---------------------------------------------------------------------------------------------------------------------
// POST /containers/create
// ---------------------------------------------------------------------------------------------------------------------

const KVM: Spec = { PathOnHost: oneOf('/dev/kvm'), PathInContainer: oneOf('/dev/kvm'), CgroupPermissions: oneOf('rwm', 'rw', 'r') }
const capName = (c: unknown) => String(c).toUpperCase().replace(/^CAP_/, '')
const secName = (s: unknown) => String(s).trim().replace(/^no-new-privileges([:=]true)?$/, 'no-new-privileges')
/** Safe only on a runtime with a kernel of its own (kata, gvisor) */
const OWN_KERNEL_SECURITY = ['seccomp=unconfined', 'apparmor=unconfined', 'systempaths=unconfined']
const BUILT_IN_NETWORKS = ['default', 'bridge', 'none']
/** The gateway's: exactly these */
const GATEWAY_SYSCTLS: Record<string, string> = { 'net.ipv4.ip_forward': '0', 'net.ipv6.conf.all.disable_ipv6': '1' }
/** Each takes a right away (the last two: sources of another network, services/egress/compose.ts); any other setting is refused. */
const SYSCTLS: Record<string, string> = { ...GATEWAY_SYSCTLS, 'net.ipv4.conf.all.rp_filter': '1', 'net.ipv4.conf.default.rp_filter': '1' }
/** The same on the container's own interface: the one option its place on its sandbox's network may have */
const STRICT_ENDPOINT: [string, string] = ['com.docker.network.endpoint.sysctls', 'net.ipv4.conf.IFNAME.rp_filter=1']
const GATEWAY_CAPS = ['NET_ADMIN', 'SETGID', 'SETUID']
const GATEWAY_ENV = ['OUT_IP', 'OUT_VIA', 'SB_IP', 'VIP']
const GATEWAY_FILE = '/etc/p9m/envoy.yaml'
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/

// The gateway's too: forwarding off. It turns forwarding on itself, for its two devices only, once its rules are in
// (images/egress/entry.sh, p9m-forward), so that nothing is forwarded while they are not
const sysctls = (allowed: Record<string, string>): Field => (v, at) => {
  if (isEmpty(v)) return undefined
  if (!isObj(v)) throw new Refused('shape', at)
  for (const [key, value] of Object.entries(v)) {
    if (!Object.prototype.hasOwnProperty.call(allowed, key) || allowed[key] !== value) throw new Refused('sysctl', `${at}.${key}`)
  }
  return v
}

/**
 * Whether this is the option `seccomp=<profile>` with this very profile, as the docker CLI sends a profile's file.
 * One much longer is not read at all.
 */
function isProfile(opt: unknown, profile: string | null): boolean {
  if (profile === null || typeof opt !== 'string' || !opt.startsWith('seccomp=') || opt.length > 4 * profile.length) return false
  try { return JSON.stringify(JSON.parse(opt.slice('seccomp='.length))) === profile } catch { return false }
}

/** A list of exactly these words (sorted), in any order, each read as Docker reads it. */
const exactly = (words: string[], name: (w: unknown) => string, rule = 'gateway'): Field => (v, at) => {
  if (isEmpty(v)) return undefined
  if (!Array.isArray(v) || v.some(w => typeof w !== 'string') || v.map(name).sort().join('\n') !== words.join('\n')) throw new Refused(rule, at)
  return v
}

const ENDPOINT: Spec = { Aliases: plain, IPAMConfig: object({ IPv4Address: plain, IPv6Address: plain }), IPAddress: plain, MacAddress: plain, DNSNames: plain, GwPriority: plain }

async function labelsOf(value: unknown, host: Host): Promise<{ labels: Labels; helper: string | null }> {
  if (!isObj(value) || Object.values(value).some(v => typeof v !== 'string')) throw new Refused('shape', 'Labels')
  const labels = value as Labels
  // The filter's own: a container could pose as one on another image, the egress gateway's above all
  if (labels[IMAGE_REF] !== undefined) throw new Refused('not allowed', `Labels.${IMAGE_REF}`)
  if (labels[PROJECT] !== undefined) {
    // Named as a sandbox's: a real one's, and never Purgatorium's own stack (a container there could pose as its registry)
    // Its folder as Purgatorium's own compose names it, never the host's path (folderOf)
    if (!await containerIsOurs(labels, host) || !inside(labels[WORKING_DIR], host.sandboxesDir) || !await host.isSandboxProject(labels[PROJECT])) throw new Refused('whose', `Labels.${PROJECT}`)
    return { labels, helper: null }
  }
  if (typeof labels[HELPER] !== 'string' || !labels[HELPER]) throw new Refused('whose', 'Labels')
  return { labels, helper: labels[HELPER] }
}

/** For a container with these labels; `gateway`: it is an egress gateway. */
async function allowedNetwork(name: unknown, host: Host, at: string, traefik: boolean, labels: Labels, gateway: boolean): Promise<void> {
  if (typeof name !== 'string') throw new Refused('shape', at)
  // Docker's own bridge would be a way out round the gateway
  if (!gateway && (BUILT_IN_NETWORKS.includes(name) || (traefik && name === TRAEFIK_NET))) return
  const network = await host.network(name)
  if (!network) throw new Refused('network', at)
  const egress = await isEgressNet(network, host)
  if (!gatewayMayJoin(gateway, egress, network.labels, labels)) throw new Refused('network', at)
  // Another sandbox's never: under an alias there it could stand in for one of that sandbox's containers. Nor does a
  // helper need one
  if (!egress && (network.labels[PROJECT] !== labels[PROJECT] || !await networkIsOurs(network.labels, host))) throw new Refused('network', at)
}

const endpointOptions: Field = (v, at) => {
  if (isEmpty(v)) return undefined
  const [option, ...more] = isObj(v) ? Object.entries(v) : []
  if (!option || more.length || option[0] !== STRICT_ENDPOINT[0] || option[1] !== STRICT_ENDPOINT[1]) throw new Refused('not allowed', at)
  return v
}

/** A container's networks (NetworkingConfig.EndpointsConfig), each where it may be, by its labels. */
const endpoints = (host: Host, labels: Labels, gateway: boolean): Field => async (v, at) => {
  if (isEmpty(v)) return undefined
  if (!isObj(v)) throw new Refused('shape', at)
  const out: Obj = {}
  for (const [name, endpoint] of Object.entries(v)) {
    await allowedNetwork(name, host, `${at}.${name}`, true, labels, gateway)
    if (name === TRAEFIK_NET) { out[name] = checkTraefikEndpoint(endpoint, labels, await host.ownProject(), `${at}.${name}`); continue }
    // The option is for a sandbox's container on its sandbox's own network (allowedNetwork: no other of its project's is left here)
    const own = !gateway && !BUILT_IN_NETWORKS.includes(name) && typeof labels[PROJECT] === 'string'
    out[name] = isEmpty(endpoint) ? {} : await read(endpoint, own ? { ...ENDPOINT, DriverOpts: endpointOptions } : ENDPOINT, `${at}.${name}`)
  }
  return out
}

/**
 * The egress gateway, a closed shape: what compose sends for exactly its service (cap_drop ALL; cap_add NET_ADMIN,
 * SETUID, SETGID; read_only; no-new-privileges; the two sysctls; its envoy.yaml mounted read-only; its four addresses;
 * restart unless-stopped; its sandbox's network and egress-net). Every other field is left out when empty and refused
 * when it holds anything: no command, user, health check, stdin, volume, tmpfs or host name of Purgatorium's choosing
 * runs or lands beside the gateway's rights.
 */
async function checkGatewayCreate(body: Obj, labels: Labels, host: Host, look: OwnVolumeLook): Promise<Obj> {
  const kept = await read(body, {
    Image: plain, Labels: texts, AttachStdout: oneOf(true), AttachStderr: oneOf(true),
    // BASH_ENV or LD_PRELOAD would run a file of Purgatorium's with the gateway's rights
    Env: (v, at) => {
      if (isEmpty(v)) return undefined
      const pairs = Array.isArray(v) ? v.map(e => (typeof e === 'string' ? /^([A-Z_]+)=(.*)$/s.exec(e) : null)) : [null]
      if (pairs.some(m => !m || !IPV4.test(m[2])) || pairs.map(m => m![1]).sort().join() !== GATEWAY_ENV.join()) throw new Refused('gateway', at)
      return v
    },
    HostConfig: object({
      // Its own sandbox's envoy.yaml as a subpath, and nothing over its files: the working directory compose writes must be
      // its project's own sandbox directory (<sandboxes>/<owner>/<project>), so the file is that project's
      Mounts: async (v, at) => {
        if (isEmpty(v)) return undefined
        if (!Array.isArray(v) || v.length !== 1) throw new Refused('gateway', at)
        const mount = await read(v[0], MOUNT, `${at}[0]`)
        await allowedSubpath(mount, 'egress', labels, host, `${at}[0]`, look)
        if (mount.Target !== GATEWAY_FILE) throw new Refused('gateway', `${at}[0]`)
        return [mount]
      },
      NetworkMode: async (v, at) => { await allowedNetwork(v, host, at, false, labels, true); return v },
      RestartPolicy: (v, at) => {
        if (isEmpty(v)) return undefined
        if (!isObj(v) || v.Name !== 'unless-stopped' || !isEmpty(v.MaximumRetryCount) || Object.keys(v).some(k => k !== 'Name' && k !== 'MaximumRetryCount')) throw new Refused('gateway', at)
        return v
      },
      CapAdd: exactly(GATEWAY_CAPS, capName, 'capability'),
      CapDrop: exactly(['ALL'], capName),
      SecurityOpt: exactly(['no-new-privileges'], secName),
      ReadonlyRootfs: oneOf(true),
      Sysctls: (v, at) => {
        if (isEmpty(v)) return undefined
        if (!isObj(v) || Object.keys(v).length !== Object.keys(GATEWAY_SYSCTLS).length) throw new Refused('gateway', at)
        return sysctls(GATEWAY_SYSCTLS)(v, at)
      },
      // Its capabilities are the host's own, not a VM's or a user namespace's
      Runtime: oneOf('runc'),
      LogConfig: object({ Type: oneOf('json-file', 'local', 'none'), Config: texts }),
      // Compose sends [0, 0]; a size only matters to a terminal, which it has none of
      ConsoleSize: (v, at) => { if (Array.isArray(v) && v.every(n => n === 0)) return undefined; if (!isEmpty(v)) throw new Refused('value', at); return undefined },
    }),
    NetworkingConfig: object({ EndpointsConfig: endpoints(host, labels, true) }),
  }, '')
  // What its shape needs, there and not only allowed
  if (kept.Env === undefined) throw new Refused('gateway', 'Env')
  const hc = isObj(kept.HostConfig) ? kept.HostConfig : {}
  for (const key of ['Mounts', 'NetworkMode', 'RestartPolicy', 'CapAdd', 'CapDrop', 'SecurityOpt', 'ReadonlyRootfs', 'Sysctls']) {
    if (hc[key] === undefined) throw new Refused(key === 'CapAdd' ? 'capability' : 'gateway', `HostConfig.${key}`)
  }
  const net = isObj(kept.NetworkingConfig) && isObj(kept.NetworkingConfig.EndpointsConfig) ? kept.NetworkingConfig.EndpointsConfig : {}
  const names = Object.keys(net)
  if (names.length !== 2 || !names.includes(EGRESS_NETWORK) || !names.includes(String(hc.NetworkMode))) throw new Refused('gateway', 'NetworkingConfig.EndpointsConfig')
  return kept
}

/** One of HostConfig.Mounts. A volume's driver and labels are not among it: with them Docker would make one on the way */
const MOUNT: Spec = {
  Type: oneOf('bind', 'volume', 'tmpfs'), Source: plain, Target: plain, ReadOnly: plain, TmpfsOptions: object({ SizeBytes: plain, Mode: plain }),
  BindOptions: object({ Propagation: oneOf('rprivate'), CreateMountpoint: plain, NonRecursive: plain }),
  VolumeOptions: object({ NoCopy: plain, Subpath: plain }),
}

/** A mount, read already, of a file of the project's own folder */
async function allowedSubpath(mount: Obj, service: string, labels: Labels, host: Host, at: string, look: OwnVolumeLook): Promise<void> {
  const volume = sandboxesVolume(await host.ownProject())
  const problem = subpathProblem(mount, { own: ownFolder(labels, host) ?? '', service, volume }) ?? await look(volume)
  if (problem) throw new Refused(problem, at)
}

/** What system-move reads: the folder `system` of a sandbox made before 0.26 */
async function allowedOldFolder(mount: Obj, host: Host, at: string, look: OwnVolumeLook): Promise<void> {
  const volume = sandboxesVolume(await host.ownProject())
  const problem = oldSystemOf(mount, volume) === null ? OLD_SYSTEM_RULE : await look(volume)
  if (problem) throw new Refused(problem, at)
}

/** A backup's mount, read already, of a sandbox's folder. before: its other mounts of that volume */
async function allowedBackupFolder(mount: Obj, before: Obj[], host: Host, at: string, look: OwnVolumeLook): Promise<void> {
  const volume = sandboxesVolume(await host.ownProject())
  const problem = backupMountProblem(mount, { volume, before }) ?? await look(volume)
  if (problem) throw new Refused(problem, at)
}

/** A mount, read already, of the volume of a mount root: the admin's host folder */
async function allowedHostFolder(mount: Obj, helper: string | null, host: Host, at: string, look: OwnVolumeLook): Promise<void> {
  const name = String(mount.Source), stack = await host.ownProject()
  const { roots: taken, inside } = await rootsNow(host), named = host.mountRoots.find(r => hostRootVolume(stack, r) === name)
  if (named !== undefined && !taken.includes(named)) throw new Refused(inside.some(r => r.root === named) ? INSIDE_ROOT_RULE : ROOT_RULE, at)
  // Of no root of now: what the look says of it tells the admin more
  const looked = await look(name)
  if (looked) throw new Refused(looked, at)
  const folder = hostFolderOf(mount, { stack, roots: taken })
  if ('problem' in folder) throw new Refused(folder.problem, at)
  if ((helper !== null && mount.ReadOnly !== true) || DOCKER_SOCKET.test(folder.path) || !await mayMountHost(folder.path, host, at)) throw new Refused(HOST_FOLDER_RULE, at)
}

async function allowedVolume(name: string, host: Host, at: string, look: OwnVolumeLook): Promise<void> {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) throw new Refused('volume', at)
  // Whole, it is every sandbox's files, or a whole folder of the host
  if (isOwnVolume(name, await host.ownProject())) throw new Refused(await look(name) ?? 'volume', at)
  // By its name alone (mayBeSystem)
  if (mayBeSystem(name)) throw new Refused(SYSTEM_RULE, at)
  const volume = await host.volume(name)
  // One that Docker would make on the way: only the backup cache
  if (!volume) { if (name !== RESTIC_CACHE) throw new Refused('volume', at); return }
  if (!await volumeIsOurs(name, volume.labels, host)) throw new Refused('volume', at)
  // An overlay's options are checked again at every container made on it: an earlier release may have made the volume
  if (volume.options && Object.keys(volume.options).length) await overlayOptions(volume.options, name, volume.labels[PROJECT] ?? '', host, at)
}

/** Which of the volumes behind the system folders a mount names, with its folder on the host; null: none of them */
async function systemMounted(source: unknown, host: Host): Promise<{ volume: SystemVolume; folder: string | null } | null> {
  const stack = await host.ownProject()
  if (typeof source !== 'string' || !mayBeSystem(source)) return null
  const found = await host.volume(source)
  const volume = found && systemVolumeOf(source, found.labels, stack)
  return volume && { volume, folder: volumeFolderOf(found) }
}

/** Whether it is one of them, and this helper may mount it so. Throws when it may not */
async function allowedSystemVolume(mount: Obj, helper: string, host: Host, at: string): Promise<boolean> {
  const found = await systemMounted(mount.Source, host)
  if (!found) return false
  const { volume, folder } = found
  // One with options is some other folder of the host
  const problem = folder === null || (volume.kind === 'system' && !await host.isSandboxProject(volume.project)) ? SYSTEM_RULE : systemMountProblem(mount, helper, volume)
  if (problem) throw new Refused(problem, at)
  if (volume.kind === 'base' && mount.ReadOnly !== true && await host.overlayOn(folder!)) throw new Refused(BASE_USED_RULE, at)
  return true
}

/** The holder (systemVolumes.ts), a closed shape as the gateway's: what `docker create` sends for exactly this container */
async function checkHolderCreate(body: Obj, labels: Labels, host: Host): Promise<Obj> {
  const project = labels[HOLDS]
  if (Object.keys(labels).sort().join() !== [HELPER, HOLDS].sort().join() || !await host.isSandboxProject(project)) throw new Refused(HOLDER_RULE, 'Labels')
  const only = (...allowed: unknown[]): Field => (v, at) => { if (!isEmpty(v) && !allowed.includes(v)) throw new Refused(HOLDER_RULE, at); return isEmpty(v) ? undefined : v }
  const kept = await read(body, {
    Image: plain, Labels: texts, Env: plain, Cmd: plain, Entrypoint: plain, AttachStdout: only(true), AttachStderr: only(true),
    HostConfig: object({
      Mounts: listOf(MOUNT), NetworkMode: only('none'), CapDrop: exactly(['ALL'], capName, HOLDER_RULE), RestartPolicy: object({ Name: only('no') }),
      LogConfig: object({ Type: oneOf('json-file', 'local', 'none'), Config: texts }), MemorySwappiness: only(-1),
      ConsoleSize: (v, at) => { if (!Array.isArray(v) ? !isEmpty(v) : v.some(n => typeof n !== 'number')) throw new Refused(HOLDER_RULE, at); return undefined },
    }),
    NetworkingConfig: object({ EndpointsConfig: object({ none: object({}) }) }),
  }, '')
  const hc = isObj(kept.HostConfig) ? kept.HostConfig : {}
  for (const key of ['NetworkMode', 'CapDrop']) if (hc[key] === undefined) throw new Refused(HOLDER_RULE, `HostConfig.${key}`)
  const mounts = Array.isArray(hc.Mounts) ? hc.Mounts as Obj[] : []
  const volumes: (SystemVolume | null)[] = []
  for (const m of mounts) { const found = await systemMounted(m.Source, host); volumes.push(found?.folder ? found.volume : null) }
  const problem = holderMountsProblem(mounts, volumes, project)
  if (problem) throw new Refused(problem, 'HostConfig.Mounts')
  checkHelper(HOLDER, kept, false)
  await allowedImage(kept.Image, HOLDER, labels, host)
  return kept
}

const DOCKER_SOCKET = /(^|\/)docker\.sock$/
/** The host's id ranges, for the base of a sysbox-vm sandbox's system folders (services/executor/systemBase.ts) */
const SUBID_FILES: Record<string, string> = { '/subuid': '/etc/subuid', '/subgid': '/etc/subgid' }

const has = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key)

/**
 * A project's own folder below the sandboxes folder, by the working directory compose writes: <owner>/<project>, or
 * <project> as in the older layout. Null: the directory is not the project's.
 */
function ownFolder(labels: Labels, host: Host): string | null {
  const dir = labels[WORKING_DIR].slice(host.sandboxesDir.length + 1)
  const parts = dir.split('/')
  return parts.length <= 2 && parts[parts.length - 1] === labels[PROJECT] && parts[0] !== BASES_DIR ? dir : null
}

/** What a sandbox's owner or the admin reads when its container cannot be made: what to do is in it */
export const OWN_FOLDER_RULE = "a host folder with Purgatorium's or Docker's own files, unmount it on the sandbox's Resources tab"

/** The form of a compose file from before 0.26 */
export const OLD_BIND_RULE = 'a path of the host instead of a subpath, restart the sandbox in the console to have it made anew'

export const ROOT_RULE = "a host folder whose entry in HOST_MOUNT_ROOTS also holds Purgatorium's or Docker's own files, name the folders themselves there, for example /srv/shared"
export const INSIDE_ROOT_RULE = 'a host folder that was an entry of HOST_MOUNT_ROOTS by itself and is inside another one now, which its folders are mounted from, restart p9m-executor to have the sandbox made anew'
const rootsNow = async (host: Pick<Host, 'mountRoots' | 'ownFolders'>): Promise<Pick<ReturnType<typeof rootsBeside>, 'roots' | 'inside'>> => (host.mountRoots.length ? rootsBeside(host.mountRoots, await host.ownFolders()) : { roots: [], inside: [] })

/**
 * A start of a container that is there, by the volumes it has: as at its create, none with the volume of a folder that
 * is mounted from a wider entry of HOST_MOUNT_ROOTS now (narrowerRoot). Throws Refused.
 */
export async function checkStart(volumes: unknown[], host: Pick<Host, 'ownProject' | 'mountRoots' | 'ownFolders' | 'volume'>): Promise<void> {
  if (!host.mountRoots.length || !volumes.length) return
  const narrower = await narrowerRoot(volumes, { stack: await host.ownProject(), named: host.mountRoots, now: () => rootsNow(host), device: async name => (await host.volume(name))?.options?.device })
  if (narrower) throw new Refused(INSIDE_ROOT_RULE, 'container')
}

/** The admin's host mounts (services/hostMounts.ts): at or under a root, but never Purgatorium's own folders */
async function mayMountHost(p: string, host: Host, at: string): Promise<boolean> {
  if (!host.mountRoots.some(root => atOrInside(p, root)) || await host.hostSandboxesDir() === null) return false
  if (ownFolderHit(p, await host.ownFolders())) throw new Refused(OWN_FOLDER_RULE, at)
  if (!(await rootsNow(host)).roots.some(root => atOrInside(p, root))) throw new Refused(ROOT_RULE, at)
  return true
}

/** The host folders of each kind, by their path; one that is not here has none. A sandbox's folder and those of HOST_MOUNT_ROOTS are subpaths */
async function helperMayBind(helper: string, p: string, readOnly: boolean, target: unknown, host: Host): Promise<boolean> {
  switch (helper) {
    case 'restic':
      if (target === REPOSITORY_FOLDER) return host.backupFolder !== null && p === hostPath(host.backupFolder)
      // An ssh config may name programs: only the host's own, never a file Purgatorium can write
      if (target === SSH_TARGET) return readOnly && p === await host.backupSshDir()
      return false
    // It is the program: only an installed runtime
    case 'kata-version': case 'sysbox-version': case 'gvisor-version': return readOnly && (await host.runtimeBinaries()).includes(p)
    case 'subid': return readOnly && typeof target === 'string' && has(SUBID_FILES, target) && SUBID_FILES[target] === p
    default: return false
  }
}

/** Of a sandbox's container none: its files and host folders are subpaths of volumes. helper: the kind, null for a sandbox */
async function allowedBind(source: unknown, readOnly: boolean, host: Host, at: string, helper: string | null, target: unknown): Promise<void> {
  const p = hostPath(source)
  if (!p || DOCKER_SOCKET.test(p)) throw new Refused('bind', at)
  const sandboxes = await host.hostSandboxesDir()
  if (helper === null) throw new Refused((sandboxes && inside(p, sandboxes)) || host.mountRoots.some(root => atOrInside(p, root)) ? OLD_BIND_RULE : 'bind', at)
  if (!await helperMayBind(helper, p, readOnly, target, host)) throw new Refused('bind', at)
}

/** A list of words as Docker's CLI and API clients send it; none when not set. A single text is refused: ours send none */
function wordsOf(v: unknown, at: string): string[] {
  if (v === null || v === undefined) return []
  if (!Array.isArray(v) || v.some(w => typeof w !== 'string')) throw new Refused('helper', at)
  return v as string[]
}

/**
 * A helper runs its kind's command and nothing else, whatever its environment and mounts (services/helperCommands.ts).
 * body: read already, so each mount is of a known shape and its source is allowed. olderExecutor: olderExecutors() of it.
 */
function checkHelper(helper: string, body: Obj, olderExecutor: boolean): void {
  const entrypoint = wordsOf(body.Entrypoint, 'Cmd')
  if (!isHelperCommand(helper, { entrypoint, cmd: wordsOf(body.Cmd, 'Cmd') })) throw new Refused('helper', 'Cmd')
  // Docker runs a health check in the container too
  if (!isEmpty(body.Healthcheck)) throw new Refused('helper', 'Healthcheck')
  if (!isHelperEnv(helper, entrypoint.length > 0, wordsOf(body.Env, 'Env'))) throw new Refused('helper', 'Env')
  const user = isEmpty(body.User) ? '' : body.User
  if (user !== helperUser(helper) && !(olderExecutor && user === '')) throw new Refused('helper', 'User')

  const hc = isObj(body.HostConfig) ? body.HostConfig : {}
  if (NO_NETWORK.includes(helper)) {
    if (hc.NetworkMode !== 'none') throw new Refused('helper', 'HostConfig.NetworkMode')
    const net = isObj(body.NetworkingConfig) && isObj(body.NetworkingConfig.EndpointsConfig) ? body.NetworkingConfig.EndpointsConfig : {}
    if (Object.keys(net).some(n => n !== 'none')) throw new Refused('helper', 'NetworkingConfig.EndpointsConfig')
  }
  if (helper === 'system-move') {
    // From a sandbox's folder into its own volume, never another's
    const mounts = Array.isArray(hc.Mounts) ? hc.Mounts as Obj[] : [], from = mounts.map(m => oldSystemOf(m, String(m.Source))).filter(n => n !== null)
    if (mounts.length !== 2 || from.length !== 1 || !mounts.some(m => m.Source === systemVolume(from[0]!) && m.Target === '/s')) throw new Refused(OLD_SYSTEM_RULE, 'HostConfig.Mounts')
  }
  /** bind: a host folder or file is bound there, which helperMayBind allowed at this place */
  const target = (t: unknown, bind: boolean, at: string) => {
    if (typeof t !== 'string' || !isHelperTarget(helper, t)) throw new Refused('helper', at)
    // What is there is the program, or (an ssh config) may name one: the host's own, never a volume or a tmpfs
    if (!bind && (t === SSH_TARGET || (RUNTIME_TARGETS as readonly string[]).includes(t))) throw new Refused('helper', at)
  }
  for (const [i, raw] of (Array.isArray(hc.Binds) ? hc.Binds : []).entries()) {
    const bind = parseBind(raw)
    target(bind?.target, bind !== null && isPath(bind.source), `HostConfig.Binds[${i}]`)
  }
  for (const t of isObj(body.Volumes) ? Object.keys(body.Volumes) : []) target(t, false, 'Volumes')
  if (!isEmpty(hc.Tmpfs)) {
    if (!isObj(hc.Tmpfs)) throw new Refused('helper', 'HostConfig.Tmpfs')
    for (const t of Object.keys(hc.Tmpfs)) target(t, false, 'HostConfig.Tmpfs')
  }
  for (const [i, mount] of (Array.isArray(hc.Mounts) ? hc.Mounts as Obj[] : []).entries()) {
    target(mount.Target, mount.Type === 'bind', `HostConfig.Mounts[${i}].Target`)
  }
}

/**
 * Whether a helper is on the executor's image and that is not the filter's own: until both are made anew at an upgrade.
 * 0.26's executor names no user, as its image is root by itself. One that names none on a later image is not root.
 */
async function olderExecutors(helper: string, image: unknown, host: Host): Promise<boolean> {
  return OWN_IMAGE_KINDS.includes(helper) && typeof image === 'string' && image !== '' && image !== await host.ownImageId() && image === await host.executorImageId()
}

/** Only the images Purgatorium runs (images.ts). A sandbox's container may also have the image one of its project has */
async function allowedImage(image: unknown, helper: string | null, labels: Labels, host: Host): Promise<void> {
  const allowed = helper !== null
    ? helperImageAllowed(helper, image, host.runtimeImages, await host.ownImageId()) ||
      (OWN_IMAGE_KINDS.includes(helper) && helperImageAllowed(helper, image, host.runtimeImages, await host.executorImageId() ?? ''))
    // Compose makes a sandbox's container again on the image it had: one from before today's list. Docker is asked only then
    : sandboxImageAllowed(image, host.runtimeImages) || (typeof image === 'string' && image !== '' && (await host.projectImages(labels[PROJECT])).includes(image))
  if (!allowed) throw new Refused('image', 'Image')
}

/** POST /images/create */
export function checkPull(query: URLSearchParams, host: Host): void {
  // The first of each, as Docker reads them
  if (!pullAllowed(query.get('fromImage'), query.get('tag'), host.runtimeImages)) throw new Refused('image', 'fromImage')
}

/**
 * A container Purgatorium asks for. Returns what goes to Docker: the same request, without the fields that were empty
 * and not listed. Throws Refused.
 */
export async function checkCreate(body: unknown, host: Host): Promise<Obj> {
  if (!isObj(body)) throw new Refused('shape', 'body')
  const { labels, helper } = await labelsOf(body.Labels, host)
  const hostConfig = isObj(body.HostConfig) ? body.HostConfig : {}
  const looked = new Map<string, Promise<string | null>>()
  const look: OwnVolumeLook = name => {
    const problem = looked.get(name) ?? host.ownVolumeProblem(name)
    looked.set(name, problem)
    return problem
  }
  const runtime = typeof hostConfig.Runtime === 'string' ? hostConfig.Runtime : ''
  const kata = runtime === 'kata'
  const ownKernel = kata || runtime === 'gvisor'
  const image = body.Image
  if (isGateway(labels, image)) {
    checkRoutingLabels(labels, host.sandboxPrefix, host.ownHosts)
    return checkGatewayCreate(body, labels, host, look)
  }
  if (helper === HOLDER) return checkHolderCreate(body, labels, host)
  const sysAdminHelper = helper !== null && SYS_ADMIN_HELPERS[helper] !== undefined && SYS_ADMIN_HELPERS[helper] === image
  const sysAdmin = sysAdminHelper && !isEmpty(hostConfig.CapAdd)
  let profiled = false

  const hostSpec: Spec = {
    // Resources and behaviour: nothing here reaches outside the container
    AutoRemove: plain, Memory: plain, MemorySwap: plain, MemoryReservation: plain, MemorySwappiness: plain, NanoCpus: plain,
    CpuShares: plain, CpuPeriod: plain, CpuQuota: plain, CpuRealtimePeriod: plain, CpuRealtimeRuntime: plain, CpusetCpus: plain,
    CpusetMems: plain, CpuCount: plain, CpuPercent: plain, PidsLimit: plain, OomKillDisable: plain, ShmSize: plain, Ulimits: listOf({ Name: plain, Soft: plain, Hard: plain }),
    RestartPolicy: object({ Name: plain, MaximumRetryCount: plain }), ReadonlyRootfs: plain, Dns: plain, DnsOptions: plain, DnsSearch: plain, ExtraHosts: plain, Init: plain,
    ConsoleSize: plain, Tmpfs: texts, BlkioWeight: plain,
    OomScoreAdj: (v, at) => { if (typeof v !== 'number' || v < 0) throw new Refused('value', at); return v },
    IpcMode: oneOf('private'), CgroupnsMode: oneOf('private'),
    // The sandboxes' runtimes are for their own containers: a helper has no need of one
    Runtime: helper !== null ? oneOf('runc') : oneOf('runc', 'sysbox-runc', 'kata', 'gvisor'),
    NetworkMode: async (v, at) => { await allowedNetwork(v, host, at, false, labels, false); return v },
    LogConfig: object({ Type: oneOf('json-file', 'local', 'none'), Config: texts }),
    Sysctls: sysctls(SYSCTLS),
    CapDrop: plain,
    CapAdd: (v, at) => {
      if (isEmpty(v)) return undefined
      if (!Array.isArray(v) || v.some(c => typeof c !== 'string')) throw new Refused('shape', at)
      if (ownKernel) return v
      if (!sysAdminHelper || v.some(c => capName(c) !== 'SYS_ADMIN')) throw new Refused('capability', at)
      return v
    },
    SecurityOpt: (v, at) => {
      if (isEmpty(v)) return undefined
      if (!Array.isArray(v)) throw new Refused('shape', at)
      return v.map(opt => {
        // Once, and as the filter's own writing of it: Docker's reading of the text that came may differ from this one
        if (sysAdmin && !profiled && isProfile(opt, host.sysAdminProfile)) { profiled = true; return `seccomp=${host.sysAdminProfile}` }
        const name = secName(opt)
        if (name !== 'no-new-privileges' && !(ownKernel && !sysAdmin && OWN_KERNEL_SECURITY.includes(name))) throw new Refused('security option', at)
        return opt
      })
    },
    // An empty list is not "nothing": it unmasks /proc and /sys. Only in a sandbox whose kernel is its own
    MaskedPaths: (v, at) => { if (v === null || v === undefined) return undefined; if (!ownKernel) throw new Refused('system paths', at); return plain(v, at) },
    ReadonlyPaths: (v, at) => { if (v === null || v === undefined) return undefined; if (!ownKernel) throw new Refused('system paths', at); return plain(v, at) },
    DeviceCgroupRules: (v, at) => {
      if (isEmpty(v)) return undefined
      if (!kata || !Array.isArray(v) || v.some(rule => rule !== 'a *:* rwm')) throw new Refused('device', at)
      return v
    },
    Devices: listOf(KVM),
    Binds: async (v, at) => {
      if (isEmpty(v)) return undefined
      if (!Array.isArray(v)) throw new Refused('shape', at)
      for (const [i, bind] of v.entries()) {
        const where = `${at}[${i}]`
        const parsed = parseBind(bind)
        if (!parsed || parsed.options.some(o => o !== 'ro' && o !== 'rw')) throw new Refused('bind', where)
        if (helper !== null && SYSTEM_HELPERS.includes(helper)) throw new Refused(SYSTEM_RULE, where)
        if (isPath(parsed.source)) await allowedBind(parsed.source, parsed.options.includes('ro'), host, where, helper, parsed.target)
        else await allowedVolume(parsed.source, host, where, look)
      }
      return v
    },
    Mounts: async (v, at) => {
      if (isEmpty(v)) return undefined
      if (!Array.isArray(v)) throw new Refused('shape', at)
      const out: unknown[] = []
      for (const [i, mount] of v.entries()) {
        const where = `${at}[${i}]`
        if (!isObj(mount)) throw new Refused('shape', where)
        const kept = await read(mount, MOUNT, where)
        if (helper !== null && kept.Type === 'volume' && await allowedSystemVolume(kept, helper, host, where)) { out.push(kept); continue }
        if (helper === 'system-move' && kept.Source === sandboxesVolume(await host.ownProject())) { await allowedOldFolder(kept, host, where, look); out.push(kept); continue }
        if (helper !== null && SYSTEM_HELPERS.includes(helper)) throw new Refused(SYSTEM_RULE, where)
        if (kept.Type === 'bind') await allowedBind(kept.Source, kept.ReadOnly === true, host, `${where}.Source`, helper, kept.Target)
        else if (kept.Type === 'volume') {
          if (typeof kept.Source !== 'string' || !kept.Source) throw new Refused('volume', `${where}.Source`)
          const stack = await host.ownProject()
          // The sandbox itself, and the look at a folder before it is mounted (services/executor/settings.ts)
          const ofRoot = kept.Source !== sandboxesVolume(stack) && isOwnVolume(kept.Source, stack) && (helper === null ? labels[SERVICE] === 'sandbox' : helper === 'mount-options')
          if (ofRoot) await allowedHostFolder(kept, helper, host, where, look)
          else if (helper === null && kept.Source === sandboxesVolume(stack)) await allowedSubpath(kept, labels[SERVICE] ?? '', labels, host, where, look)
          else if (helper === 'restic' && kept.Source === sandboxesVolume(stack)) await allowedBackupFolder(kept, out.filter((m): m is Obj => isObj(m) && m.Source === kept.Source), host, where, look)
          else if (isObj(kept.VolumeOptions) && !isEmpty(kept.VolumeOptions.Subpath)) throw new Refused('subpath', where)
          else await allowedVolume(kept.Source, host, `${where}.Source`, look)
        } else if (kept.Type !== 'tmpfs' || kept.Source !== undefined) throw new Refused('mount', where)
        out.push(kept)
      }
      return out
    },
  }

  const kept = await read(body, {
    Hostname: plain, Domainname: plain, User: plain, AttachStdin: plain, AttachStdout: plain, AttachStderr: plain, Tty: plain,
    OpenStdin: plain, StdinOnce: plain, Env: plain, Cmd: plain, Entrypoint: plain, Image: plain, WorkingDir: plain, Labels: texts,
    StopSignal: plain, StopTimeout: plain, 
    Healthcheck: object({ Test: plain, Interval: plain, Timeout: plain, Retries: plain, StartPeriod: plain, StartInterval: plain }), NetworkDisabled: plain, ExposedPorts: names, Shell: plain,
    ArgsEscaped: plain, MacAddress: plain,
    // Anonymous volumes: container paths only
    Volumes: names,
    HostConfig: object(hostSpec),
    NetworkingConfig: object({ EndpointsConfig: endpoints(host, labels, false) }),
  }, '')
  // Without it SYS_ADMIN is a way to mount the host's disks
  if (sysAdmin && !profiled) throw new Refused('security option', 'HostConfig.SecurityOpt')
  if (helper !== null) checkHelper(helper, kept, await olderExecutors(helper, image, host))
  // An empty list is not "none": Docker would run the command's first word instead of the image's entrypoint
  if (isEmpty(kept.Entrypoint)) delete kept.Entrypoint
  await allowedImage(image, helper, labels, host)
  // Docker's DNS answers for a container's host name too, on every network it is on
  for (const field of ['Hostname', 'Domainname']) if (helper === null && !isEmpty(kept[field])) throw new Refused(ALIAS_RULE, field)
  if (helper === null) checkSandboxShape(kept, labels, host.runtimeServices, bind => parseBind(bind)?.target)
  checkRoutingLabels(labels, host.sandboxPrefix, host.ownHosts)
  return kept
}

// ---------------------------------------------------------------------------------------------------------------------
// The other bodies
// ---------------------------------------------------------------------------------------------------------------------

const EXEC: Spec = { AttachStdin: plain, AttachStdout: plain, AttachStderr: plain, Tty: plain, Cmd: plain, Env: plain, WorkingDir: plain, User: plain, DetachKeys: plain, ConsoleSize: plain }

/** A command in a sandbox (never privileged: the field is not listed). */
export const checkExec = (body: unknown): Promise<Obj> => read(body, EXEC, '')

// Read by whoever finds a command refused
export const VM_EXEC_RULE = "in a sandbox that is a VM Purgatorium runs commands only in the VM, not beside the program that starts it"
/** The program of a qemu sandbox's container that runs a command in its VM (its p9m.exec label, services/guestExec.ts) */
export const VM_EXEC = 'p9m-vm-exec'

/**
 * A sandbox's container on the host's own kernel, by Docker's HostConfig of it. Not one left from the removed dind
 * runtime: it has no VM to run a command in, is privileged as it is, and cannot be made again.
 */
export const runsOnHost = (hostConfig: unknown): boolean =>
  !isObj(hostConfig) || (hostConfig.Privileged !== true && (isEmpty(hostConfig.Runtime) || hostConfig.Runtime === 'runc'))

/** A command in the VM of a qemu sandbox: as services/guestExec.ts writes it, its settings among the command's own words */
export async function checkVmExec(body: unknown): Promise<Obj> {
  const kept = await checkExec(body)
  if (!Array.isArray(kept.Cmd) || kept.Cmd[0] !== VM_EXEC) throw new Refused(VM_EXEC_RULE, 'Cmd')
  for (const field of ['Env', 'WorkingDir', 'User']) if (!isEmpty(kept[field])) throw new Refused(VM_EXEC_RULE, field)
  return kept
}

/** In Purgatorium's own stack: the registry's garbage collection, word for word, and nothing with it. */
export async function checkRegistryExec(body: unknown): Promise<Obj> {
  const kept = await read(body, { Cmd: plain, AttachStdin: empty, AttachStdout: plain, AttachStderr: plain, Tty: empty }, '')
  if (!Array.isArray(kept.Cmd) || kept.Cmd.length !== REGISTRY_GC.length || kept.Cmd.some((word, i) => word !== REGISTRY_GC[i])) throw new Refused('own stack', 'Cmd')
  return kept
}

/**
 * In a gateway: Purgatorium's own commands (services/egress/image.ts gatewayCommand: the reading of what its rules
 * dropped, the ping set's add, delete and flush of one address), word by word, and nothing with them.
 */
export async function checkGatewayExec(body: unknown): Promise<Obj> {
  const kept = await read(body, { Cmd: plain, AttachStdin: empty, AttachStdout: plain, AttachStderr: plain, Tty: empty }, '')
  if (!gatewayCommand(kept.Cmd)) throw new Refused('gateway', 'Cmd')
  return kept
}

/** Whether words is exactly this command. */
export const sameWords = (words: unknown, cmd: string[]): boolean =>
  Array.isArray(words) && words.length === cmd.length && words.every((word, i) => word === cmd[i])

/** The CPU weight of a new sandbox until it is up (services/executor/startBoost.ts); Docker's own default is 1024 */
export const START_SHARES = 4096

/**
 * The limits of a container; or, alone, the CPU weight of a sandbox itself (`sandbox`: mayExec), which it has while it
 * starts and gives back: a whole number up to START_SHARES. A weight shares out busy CPUs and lifts no limit.
 */
export async function checkUpdate(body: unknown, sandbox: boolean): Promise<Obj> {
  if (!isObj(body) || isEmpty(body.CpuShares)) return read(body, { NanoCpus: plain, CpuQuota: plain, CpuPeriod: plain, Memory: plain, MemorySwap: plain }, '')
  if (!sandbox) throw new Refused('not allowed', 'CpuShares')
  return read(body, { CpuShares: (v, at) => { if (!Number.isInteger(v) || Number(v) < 2 || Number(v) > START_SHARES) throw new Refused('value', at); return v } }, '')
}

/**
 * opt/sandboxes/.Bases: before 0.26 the image's system folders that sysbox-vm sandboxes share, until the last of them is
 * moved (services/executor/systemBase.ts). No owner's folder can have this name (ownerDirName lowers it).
 */
export const BASES_DIR = '.Bases'

/**
 * The one shape of a volume with options: a sysbox-vm system folder, an overlay of a base's folder (read only) with the
 * sandbox's own upper and work folders, in the two volumes that only helpers write. Any other option (a bind of the
 * host's /, an nfs share, a second lower folder) is refused, and so is an overlay as before 0.26, of folders below
 * opt/sandboxes: whoever has that folder could put a link in place of one of them.
 */
async function overlayOptions(v: unknown, name: unknown, project: string, host: Host, at: string): Promise<Obj> {
  if (!isObj(v) || Object.keys(v).sort().join() !== 'device,o,type' || v.type !== 'overlay' || v.device !== 'overlay' || typeof v.o !== 'string') throw new Refused('overlay', at)
  // The kernel reads a backslash in the options as an escape: none, whatever it would escape
  if (v.o.includes('\\')) throw new Refused('overlay', `${at}.o`)
  const stack = await host.ownProject()
  const problem = await overlayProblem(v.o, name, { project, stack, volume: n => host.volume(n) })
  if (problem) throw new Refused(problem, `${at}.o`)
  return { type: 'overlay', device: 'overlay', o: v.o }
}

/**
 * The name of a volume or network being made: its project's, as compose names it (<project>_<key>). Under another one
 * it would be ready, and a sandbox's by its label, for whoever makes theirs of that name later. The own stack's are
 * looked at by themselves: a project may be called <stack>_p9m. One that is there already is told by its label alone.
 */
async function projectsName(name: unknown, project: string, host: Host): Promise<void> {
  const own = await host.ownProject()
  if (typeof name !== 'string' || !name.startsWith(`${project}_`) || name === `${project}_` || isOwnVolume(name, own) || isBaseName(name) || STACK_NAMES.some(key => name === `${own}_${key}`)) throw new Refused('whose', 'Name')
}

export async function checkVolumeCreate(body: unknown, host: Host): Promise<Obj> {
  const kept = await read(body, { Name: plain, Labels: texts, Driver: oneOf('local'), 
    // Read whole by overlayOptions below
    DriverOpts: v => (isEmpty(v) ? undefined : v) }, '')
  const labels = isObj(kept.Labels) ? kept.Labels as Labels : {}
  if (labels[BASE_LABEL] !== undefined) {
    const stack = await host.ownProject()
    if (labels[BASE_LABEL] !== stack || Object.keys(labels).length !== 1) throw new Refused('whose', 'Labels')
    if (typeof kept.Name !== 'string' || baseKeyOf(kept.Name, stack) === null) throw new Refused('whose', 'Name')
    if (kept.DriverOpts !== undefined) throw new Refused('overlay', 'DriverOpts')
    return kept
  }
  if (labels[PROJECT] === undefined || !await host.isSandboxProject(labels[PROJECT])) throw new Refused('whose', `Labels.${PROJECT}`)
  await projectsName(kept.Name, labels[PROJECT], host)
  if (labels[SYSTEM_LABEL] !== undefined) {
    if (labels[SYSTEM_LABEL] !== await host.ownProject()) throw new Refused('whose', 'Labels')
    if (kept.Name !== systemVolume(labels[PROJECT])) throw new Refused('whose', 'Name')
    if (kept.DriverOpts !== undefined) throw new Refused('overlay', 'DriverOpts')
  } else if (mayBeSystem(String(kept.Name))) throw new Refused(SYSTEM_NAME_RULE, 'Name')
  if (kept.DriverOpts !== undefined) kept.DriverOpts = await overlayOptions(kept.DriverOpts, kept.Name, labels[PROJECT], host, 'DriverOpts')
  return kept
}

function ipv4(text: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text)
  if (!m || m.slice(1).some(n => Number(n) > 255)) return null
  return m.slice(1).reduce((sum, n) => sum * 256 + Number(n), 0)
}

/** An IPv4 address or block that lies wholly inside the pool. */
export function inPool(block: unknown, pool: string): boolean {
  const parse = (text: string) => {
    const [address, prefix = '32'] = text.split('/')
    const base = ipv4(address), bits = Number(prefix)
    if (base === null || !/^\d+$/.test(prefix) || bits > 32) return null
    const size = 2 ** (32 - bits)
    return { first: Math.floor(base / size) * size, size, bits }
  }
  if (typeof block !== 'string') return false
  const a = parse(block), p = parse(pool)
  return !!a && !!p && a.bits >= p.bits && a.first >= p.first && a.first + a.size <= p.first + p.size
}

export async function checkNetworkCreate(body: unknown, host: Host): Promise<Obj> {
  const inside = (v: unknown, at: string) => { if (isEmpty(v)) return undefined; if (!inPool(v, host.subnetPool)) throw new Refused('subnet', at); return v }
  const kept = await read(body, {
    Name: plain, Labels: texts, Driver: oneOf('bridge', 'macvlan'), Scope: oneOf('local'), Internal: plain, EnableIPv4: oneOf(true),
    // A bridge without an address of the host on it (the qemu runtime's sandbox network behind its gateway)
    Options: (v, at) => {
      if (isEmpty(v)) return undefined
      if (!isObj(v)) throw new Refused('shape', at)
      for (const [key, value] of Object.entries(v)) if (key !== 'com.docker.network.bridge.inhibit_ipv4' || value !== 'true') throw new Refused('value', `${at}.${key}`)
      return v
    },
    IPAM: object({ Driver: oneOf('default'), Config: listOf({ Subnet: inside, IPRange: inside, Gateway: inside }) }),
  }, '')
  // A macvlan network with a parent is on the host's own interface, out on its LAN; without one, internal, it is closed
  if (kept.Driver === 'macvlan') {
    if (kept.Internal !== true) throw new Refused('macvlan', 'Internal')
    if (kept.Options !== undefined) throw new Refused('macvlan', 'Options')
  }
  const labels = isObj(kept.Labels) ? kept.Labels as Labels : {}
  if (labels[PROJECT] === undefined || !await host.isSandboxProject(labels[PROJECT])) throw new Refused('whose', `Labels.${PROJECT}`)
  await projectsName(kept.Name, labels[PROJECT], host)
  return kept
}

/** The body of a network connect: which container, and how it joins. */
export const checkNetworkJoin = (body: unknown): Promise<Obj> =>
  read(body, { Container: plain, EndpointConfig: object(ENDPOINT) }, '')

/** How it joins traefik-net, once Docker said whose container it is: as at its create */
export const checkTraefikJoin = async (kept: Obj, labels: Labels, host: Host): Promise<Obj> =>
  ({ ...kept, EndpointConfig: checkTraefikEndpoint(kept.EndpointConfig, labels, await host.ownProject(), 'EndpointConfig') })

// ---------------------------------------------------------------------------------------------------------------------
// The calls
// ---------------------------------------------------------------------------------------------------------------------

export type Target = 'container' | 'exec' | 'volume' | 'network' | 'none'
export type Body = 'create' | 'exec' | 'update' | 'volume' | 'network' | 'join' | 'none'
export interface Route {
  name: string
  target: Target
  /** The id or name in the path, when the call has one. */
  id?: string
  /** What follows the id (`/start`), to write the path again with the id Docker gave. */
  rest?: string
  body: Body
  /** Query parameters sent on. */
  query: string[]
  /** Others are dropped, not refused (dockerode repeats its body's fields in the query of a create). */
  dropQuery?: boolean
  /** Its body goes on as it came, unread; any other call whose body is 'none' goes on without one. */
  rawBody?: boolean
  /** May turn into a raw stream (attach, exec start). */
  upgrade?: boolean
  /** Also allowed on a container of Purgatorium's own stack. */
  ownStack?: 'read' | 'registry'
  /** The call removes its target. */
  removes?: boolean
}

// A name or id. "." and ".." are refused before any pattern is tried
const ID = '([A-Za-z0-9][A-Za-z0-9_.-]*)'
type Row = Omit<Route, 'id' | 'rest'> & { method: string; path: RegExp }
const row = (method: string, path: string, target: Target, query: string[] = [], more: Partial<Route> = {}): Row =>
{
  // What follows the id is its own group: looking for the id in the path would find it in "/containers/" first
  const at = path.indexOf(ID)
  const pattern = at < 0 ? path : `${path.slice(0, at)}${ID}(${path.slice(at + ID.length)})`
  return { method, path: new RegExp(`^${pattern}$`), name: path.replace(ID, '{id}'), target, body: 'none', query, ...more }
}

const ROWS: Row[] = [
  row('GET', '/_ping', 'none'), row('HEAD', '/_ping', 'none'), row('GET', '/version', 'none'), row('GET', '/info', 'none'),
  row('GET', '/containers/json', 'none', ['all', 'filters', 'limit', 'size']),
  row('GET', '/volumes', 'none', ['filters']),
  row('GET', '/networks', 'none', ['filters']),
  row('POST', '/images/create', 'none', ['fromImage', 'tag', 'platform']),
  row('POST', '/containers/create', 'none', ['name', 'platform'], { body: 'create', dropQuery: true }),
  row('GET', `/containers/${ID}/json`, 'container', ['size'], { ownStack: 'read' }),
  row('GET', `/containers/${ID}/logs`, 'container', ['stdout', 'stderr', 'timestamps', 'tail', 'since', 'until', 'follow', 'details']),
  row('GET', `/containers/${ID}/stats`, 'container', ['stream', 'one-shot']),
  row('POST', `/containers/${ID}/start`, 'container'),
  row('POST', `/containers/${ID}/stop`, 'container', ['t', 'signal']),
  row('POST', `/containers/${ID}/restart`, 'container', ['t', 'signal']),
  row('POST', `/containers/${ID}/kill`, 'container', ['signal']),
  row('POST', `/containers/${ID}/wait`, 'container', ['condition']),
  row('POST', `/containers/${ID}/rename`, 'container', ['name']),
  row('POST', `/containers/${ID}/attach`, 'container', ['stream', 'stdin', 'stdout', 'stderr', 'logs', 'detachKeys'], { upgrade: true }),
  row('POST', `/containers/${ID}/update`, 'container', [], { body: 'update' }),
  row('POST', `/containers/${ID}/exec`, 'container', [], { body: 'exec', ownStack: 'registry' }),
  row('DELETE', `/containers/${ID}`, 'container', ['force', 'v'], { removes: true }),
  row('POST', `/exec/${ID}/start`, 'exec', [], { upgrade: true, rawBody: true, ownStack: 'registry' }),
  row('POST', `/exec/${ID}/resize`, 'exec', ['h', 'w']),
  row('GET', `/exec/${ID}/json`, 'exec', [], { ownStack: 'registry' }),
  row('POST', '/volumes/create', 'none', [], { body: 'volume' }),
  row('GET', `/volumes/${ID}`, 'volume'),
  row('DELETE', `/volumes/${ID}`, 'volume', ['force'], { removes: true }),
  row('POST', '/networks/create', 'none', [], { body: 'network' }),
  row('GET', `/networks/${ID}`, 'network', ['verbose', 'scope']),
  row('DELETE', `/networks/${ID}`, 'network', [], { removes: true }),
  row('POST', `/networks/${ID}/connect`, 'network', [], { body: 'join' }),
]

const VERSION_PREFIX = /^\/v\d+\.\d+(?=\/)/
// An image reference: repository path, tag or digest. No "..", no "//" (checked before)
const IMAGE_JSON = /^\/images\/([A-Za-z0-9][A-Za-z0-9_.:@/-]*)\/json$/

/** The call a request is, with the query it may carry on. Throws Refused for anything not listed. */
export function routeOf(method: string, url: string): { route: Route; path: string; query: URLSearchParams } {
  const q = url.indexOf('?')
  const rawPath = q < 0 ? url : url.slice(0, q)
  // Docker cleans the path: "..", "." and "//" would name another call than the one read here; "%" could hide them
  if (!rawPath.startsWith('/') || rawPath.includes('%') || rawPath.includes('//') || rawPath.split('/').some(part => part === '.' || part === '..')) throw new Refused('path', 'path')
  const path = rawPath.replace(VERSION_PREFIX, '')
  const m = method.toUpperCase()
  let found: Route | null = null
  for (const r of ROWS) {
    if (r.method !== m) continue
    const hit = r.path.exec(path)
    if (!hit) continue
    const { method: _method, path: _path, ...route } = r
    found = hit[1] === undefined ? route : { ...route, id: hit[1], rest: hit[2] }
    break
  }
  if (!found && m === 'GET' && IMAGE_JSON.test(path)) found = { name: '/images/{ref}/json', target: 'none', body: 'none', query: ['manifests'] }
  if (!found) throw new Refused('call', `${m} ${path.replace(/[^\x21-\x7e]/g, '?').slice(0, 120)}`)
  const given = new URLSearchParams(q < 0 ? '' : url.slice(q + 1))
  const query = new URLSearchParams()
  for (const [key, value] of given) {
    if (found.query.includes(key)) query.append(key, value)
    else if (!found.dropQuery) throw new Refused('query', key.replace(/[^\w.-]/g, '?').slice(0, 60))
  }
  return { route: found, path, query }
}
