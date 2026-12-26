import yaml from 'js-yaml'
import { parseMemory } from '../../services/resources'

/**
 * The create bodies compose (5.x) sends for a sandbox's compose file, in the shape of those it was recorded sending
 * (tests/services/dockerFilter/fixtures/recorded.txt): $$ is $, a command given as a text is split into words, binds
 * with their mode, named volumes under the project's name, the long syntax as Mounts, each network an endpoint whose
 * aliases begin with the container's name and the service's. An external volume goes by its own name.
 */

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const mapOf = (v: unknown): Obj => (isObj(v) ? v : {})

/** A text as compose splits it: spaces, '…' and "…" */
export function words(text: string): string[] {
  return [...text.matchAll(/(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([^\s"']+))/g)].map(m => m[1]?.replace(/\\(["\\$`])/g, '$1') ?? m[2] ?? m[3])
}
const command = (v: unknown): string[] | null => (v === undefined || v === null ? null : Array.isArray(v) ? v.map(String) : words(String(v)))

/** Every $$ a $, at any depth, as compose's interpolation leaves it. A $ before a name would be a variable: none is left */
function interpolated(v: unknown): unknown {
  if (typeof v === 'string') {
    if (/(^|[^$])(\$\$)*\$[A-Za-z_{]/.test(v)) throw new Error(`a variable in the compose file: ${v}`)
    return v.replace(/\$\$/g, '$')
  }
  if (Array.isArray(v)) return v.map(interpolated)
  return isObj(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, interpolated(x)])) : v
}

/** Compose's own labels and the file's, which may be a map or a list */
function labels(v: unknown): Record<string, string> {
  const pairs = Array.isArray(v) ? v.map(l => [String(l).split('=')[0], String(l).split('=').slice(1).join('=')]) : Object.entries(mapOf(v))
  return Object.fromEntries(pairs.map(([k, x]) => [k, x === null ? '' : String(x)]))
}

/** The volume docker-filter makes of opt/sandboxes, for Purgatorium's own project p9m */
export const SANDBOXES_VOLUME = 'p9m_sandboxes'

/** A new compose file as 0.25 wrote it: each file of the sandbox a bind of its folder (on the host: dir) */
export function withBinds(compose: string, dir: string): string {
  const doc = yaml.load(compose, { schema: yaml.CORE_SCHEMA }) as { services: Record<string, Obj>; volumes?: Obj }
  for (const s of Object.values(doc.services)) {
    if (!Array.isArray(s.volumes)) continue
    s.volumes = s.volumes.map((v: unknown) => {
      const sub = isObj(v) && v.source === 'p9m_files' ? String(mapOf(v.volume).subpath).split('/').slice(2).join('/') : null
      return sub === null ? v : `${dir}/${sub}:${String((v as Obj).target)}${(v as Obj).read_only ? ':ro' : ''}`
    })
  }
  delete doc.volumes?.p9m_files
  return yaml.dump(doc, { lineWidth: -1 })
}

/** What frps and socat have since 0.27, in the words of a runtime's file: written out here, so that a change of it is seen */
export const BESIDE_NOW: Record<string, { user: string; cap_drop: string[]; security_opt: string[] }> = {
  frps: { user: '10004:10001', cap_drop: ['ALL'], security_opt: ['no-new-privileges:true'] },
  socat: { user: '10005:10005', cap_drop: ['ALL'], security_opt: ['no-new-privileges:true'] },
}
/** A body of an earlier release, with that as compose sends it (as it was recorded sending the gateway's) */
export function notRoot<T extends Obj>(service: string | undefined, body: T): T {
  const now = service ? BESIDE_NOW[service] : undefined
  return now ? { ...body, User: now.user, HostConfig: { ...mapOf(body.HostConfig), CapDrop: now.cap_drop, SecurityOpt: now.security_opt } } : body
}
/** The same in a file or in what `docker compose config` says of it */
export function notRootIn<T extends Obj>(config: T): T {
  const services = Object.fromEntries(Object.entries(mapOf(config.services)).map(([k, s]) => [k, { ...mapOf(s), ...BESIDE_NOW[k] }]))
  return { ...config, services }
}

export interface CreateBody extends Obj { Image: string; Labels: Record<string, string>; HostConfig: Obj; NetworkingConfig: { EndpointsConfig: Record<string, Obj & { Aliases: string[] }> } }

/** By service. dir: the working directory, as the executor sees the sandbox's folder */
export function createBodies(compose: string, project: string, dir = `/opt/sandboxes/admin/${project}`): Record<string, CreateBody> {
  // Not the timestamp type of YAML: compose takes a label's date as the text it is
  const doc = interpolated(yaml.load(compose, { schema: yaml.CORE_SCHEMA })) as { services: Record<string, Obj>; volumes?: Obj }
  const volumeName = (key: string) => { const v = mapOf(mapOf(doc.volumes)[key]); return v.external ? String(v.name ?? key) : `${project}_${key}` }
  return Object.fromEntries(Object.entries(doc.services).map(([service, s]) => {
    const container = String(s.container_name ?? `${project}-${service}-1`)
    const volumes = (Array.isArray(s.volumes) ? s.volumes : []) as unknown[]
    const nets = s.networks === undefined ? { default: null } : Array.isArray(s.networks) ? Object.fromEntries(s.networks.map(n => [String(n), null])) : mapOf(s.networks)
    const netName = (n: string) => (n === 'default' ? `${project}_default` : n)
    const check = isObj(s.healthcheck) ? s.healthcheck : null
    const env = Array.isArray(s.environment) ? s.environment.map(String) : Object.entries(mapOf(s.environment)).map(([k, v]) => `${k}=${String(v)}`)
    return [service, {
      Hostname: String(s.hostname ?? ''), Domainname: '', User: String(s.user ?? ''), AttachStdin: false, AttachStdout: true, AttachStderr: true, Tty: false, OpenStdin: false, StdinOnce: false,
      Env: env, Cmd: command(s.command), Image: String(s.image), Volumes: null, WorkingDir: String(s.working_dir ?? ''), Entrypoint: command(s.entrypoint),
      ...(check ? { Healthcheck: { Test: check.test, Interval: 1e10, Timeout: 2e9, Retries: check.retries } } : {}),
      Labels: { ...labels(s.labels), 'com.docker.compose.project': project, 'com.docker.compose.project.working_dir': dir, 'com.docker.compose.service': service, 'com.docker.compose.oneoff': 'False' },
      HostConfig: {
        Binds: volumes.flatMap(v => {
          if (typeof v !== 'string') return []
          const [src, dst, mode] = v.split(':')
          return [`${src.startsWith('/') ? src : `${project}_${src}`}:${dst}:${mode ?? 'rw'}`]
        }),
        Mounts: volumes.flatMap(v => (!isObj(v) ? [] : [{
          Type: v.type, Source: v.type === 'volume' ? volumeName(String(v.source)) : v.source, Target: v.target, ...(v.read_only ? { ReadOnly: true } : {}),
          ...(isObj(v.volume) ? { VolumeOptions: { ...(v.volume.nocopy ? { NoCopy: true } : {}), ...(v.volume.subpath ? { Subpath: v.volume.subpath } : {}) } } : {}), ...(isObj(v.bind) ? { BindOptions: {} } : {}),
        }])),
        NetworkMode: netName(Object.keys(nets)[0]), RestartPolicy: s.restart ? { Name: s.restart, MaximumRetryCount: 0 } : null,
        LogConfig: isObj(s.logging) ? { Type: s.logging.driver, Config: s.logging.options } : null,
        CapAdd: (Array.isArray(s.cap_add) ? s.cap_add : []).map(c => `CAP_${String(c)}`), CapDrop: s.cap_drop ?? null,
        // systempaths=unconfined: compose sends empty lists of masked paths instead
        SecurityOpt: Array.isArray(s.security_opt) ? s.security_opt.filter(o => o !== 'systempaths=unconfined') : null,
        ...(Array.isArray(s.security_opt) && s.security_opt.includes('systempaths=unconfined') ? { MaskedPaths: [], ReadonlyPaths: [] } : {}),
        ReadonlyRootfs: s.read_only === true, Sysctls: s.sysctls ?? null, Dns: s.dns ?? null, Runtime: s.runtime ?? '', Privileged: s.privileged === true,
        Devices: (Array.isArray(s.devices) ? s.devices : []).map(d => ({ PathOnHost: String(d).split(':')[0], PathInContainer: String(d).split(':')[1] ?? String(d), CgroupPermissions: 'rwm' })),
        DeviceCgroupRules: s.device_cgroup_rules ?? null, ConsoleSize: [0, 0],
      },
      NetworkingConfig: { EndpointsConfig: Object.fromEntries(Object.entries(nets).map(([n, e]) => {
        const at = mapOf(e)
        return [netName(n), {
          IPAMConfig: at.ipv4_address ? { IPv4Address: at.ipv4_address } : null, Links: null, Aliases: [container, service, ...(Array.isArray(at.aliases) ? at.aliases.map(String) : [])],
          MacAddress: String(at.mac_address ?? ''), DriverOpts: at.driver_opts ?? null, GwPriority: 0, NetworkID: '', IPAddress: '', DNSNames: null,
        }]
      })) },
    } as CreateBody]
  }))
}

/**
 * What `docker compose config --format json` says of such a file, as far as services/composeBodies.ts reads it (held to
 * the recorded outputs by its test): everything in the long form, each $ as $$.
 */
export function configOf(compose: string, project: string): Obj {
  const doc = yaml.load(compose, { schema: yaml.CORE_SCHEMA }) as { services: Record<string, Obj>; volumes?: Obj; networks?: Obj }
  const escaped = (list: string[] | null) => list?.map(w => w.replace(/\$(?!\$)/g, '$$$$')) ?? null
  // A text's $$ is one already; words() leaves it
  const split = (v: unknown) => (typeof v === 'string' ? escaped(words(v.replace(/\$\$/g, '$'))) : v ?? null)
  const named = (all: unknown) => Object.fromEntries(Object.entries(mapOf(all)).map(([key, v]) => { const x = mapOf(v); return [key, { name: x.external ? key : `${project}_${key}`, ...x }] }))
  return {
    name: (doc as Obj).name ?? project, volumes: named(doc.volumes), networks: { default: { name: `${project}_default` }, ...named(doc.networks) },
    services: Object.fromEntries(Object.entries(doc.services).map(([service, s]) => [service, {
      ...s, command: split(s.command), entrypoint: split(s.entrypoint),
      labels: labels(s.labels),
      ...Object.fromEntries(['mem_limit', 'memswap_limit'].filter(k => s[k] !== undefined).map(k => [k, /^\d+$/.test(String(s[k])) ? s[k] : parseMemory(String(s[k]))])),
      ...(s.environment ? { environment: Array.isArray(s.environment) ? Object.fromEntries(s.environment.map(e => { const [k, ...v] = String(e).split('='); return [k, v.join('=')] })) : s.environment } : {}),
      networks: Array.isArray(s.networks) ? Object.fromEntries(s.networks.map(n => [String(n), null])) : s.networks ?? { default: null },
      ...(s.volumes ? { volumes: (s.volumes as unknown[]).map(v => {
        if (typeof v !== 'string') return v
        const [source, target, mode] = v.split(':'), isBind = /^[/.~]/.test(source)
        return { type: isBind ? 'bind' : 'volume', source, target, ...(mode === 'ro' ? { read_only: true } : {}), ...(isBind ? { bind: { create_host_path: true } } : { volume: {} }) }
      }) } : {}),
    }])),
  }
}

/** A sandbox's file with host folders as 0.25 wrote them: binds, and the label */
export function withOldMounts(compose: string, mounts: { host: string; target: string; readonly: boolean }[]): string {
  const doc = yaml.load(compose) as { services: { sandbox: { volumes?: unknown[]; labels?: Record<string, string> } } }, sb = doc.services.sandbox
  const root = sb.labels?.['p9m.guest-root'] ?? ''
  sb.volumes = [...(sb.volumes ?? []), ...mounts.map(m => ({ type: 'bind', source: m.host, target: root + m.target, read_only: m.readonly, bind: { create_host_path: false } }))]
  sb.labels = { ...sb.labels, 'p9m.mounts': JSON.stringify(mounts) }
  return yaml.dump(doc, { lineWidth: -1 })
}
