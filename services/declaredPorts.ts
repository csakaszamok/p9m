import fs from 'fs'
import path from 'path'
import type { Access } from './appAccess/level'
import { parseAllow } from './appAccess/allow'
import { appsDomain } from './domains'
import { FRPS_PORTS } from './frpsApi'
import { sandboxParent } from './sandboxPaths'
import type { InnerContainer } from './tcpNames'

/**
 * The ports the owner of a sandbox without Docker (apps: declared) gives addresses to, from the console or the API:
 * what the labels of its containers are in a Docker sandbox. http: `<raw>-<name>.<domain>`; a `-tcp` address only for
 * `type: "tcp"` (the opt-in, like `p9m.tcp: "true"`) or `access: "public"`, as for a labelled app.
 */
export interface DeclaredPort { port: number; name: string; type: 'http' | 'tcp'; access?: Access; allow?: string[] }

/** The ports API on a sandbox whose apps come from labels (a Docker sandbox): 409. */
export const LABELS_SANDBOX = "this sandbox's apps come from its containers' labels"

/** A DNS label, as `p9m.subdomain`. */
const NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/
/** The sandbox's own addresses: its SSH, its Docker, the wake page and the Claude Code container. */
const RESERVED = ['shell', 'docker', 'p9m-wake', 'claude-code']
const ACCESS: Access[] = ['public', 'certificate', 'domain', 'invited', 'owner']
const MAX_PORTS = 50
/** frps listens on every declared port of the sandbox (its tcp proxies), on 22 (the machine's SSH) and on its own. */
const FRPS_LOWEST = Math.min(FRPS_PORTS.bind, FRPS_PORTS.vhost, FRPS_PORTS.api)
/** frpc's admin API in the machine (foxglove vm/frpc-base.sh): it holds the tunnel's token, never an app's port. */
const FRPC_ADMIN = 7400

function problemOf(p: unknown, i: number): string | null {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return `port ${i}: must be an object {port, name, type, access}`
  const { port, name, type, access, allow } = p as Record<string, unknown>
  const label = typeof name === 'string' && name ? `port ${i} (${name})` : `port ${i}`
  if (typeof name !== 'string' || !NAME.test(name)) return `${label}: the name must be lowercase letters, digits and dashes, at most 63, not starting or ending with a dash`
  if (RESERVED.includes(name)) return `${label}: ${name} is the sandbox's own address`
  if (/-(tcp|docker)$/.test(name)) return `${label}: a name must not end in -tcp or -docker`
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return `${label}: the port must be a whole number from 1 to 65535`
  if (port === 22) return `${label}: 22 is the machine's SSH, which has its own address`
  if (port === FRPC_ADMIN) return `${label}: ${FRPC_ADMIN} is the machine's tunnel client's own`
  if (port >= FRPS_LOWEST) return `${label}: ports from ${FRPS_LOWEST} up are the sandbox tunnel's own`
  if (type !== 'http' && type !== 'tcp') return `${label}: type must be http or tcp`
  if (access !== undefined && !(ACCESS as unknown[]).includes(access)) return `${label}: access must be one of ${ACCESS.join(', ')}`
  if (allow !== undefined) {
    if (access !== 'invited') return `${label}: allow is only for access invited`
    if (!Array.isArray(allow) || allow.some(a => typeof a !== 'string') || parseAllow(allow.join(',')).invalid) return `${label}: allow must be a list of email addresses and @domains`
  }
  return null
}

/** The list as given, checked; or what is wrong with it, naming the entry. */
export function validatePorts(input: unknown): { ports: DeclaredPort[] } | { error: string } {
  if (!Array.isArray(input)) return { error: 'ports must be a list of {port, name, type, access}' }
  if (input.length > MAX_PORTS) return { error: `at most ${MAX_PORTS} ports` }
  const names = new Set<string>(), numbers = new Set<number>()
  const ports: DeclaredPort[] = []
  for (const [i, p] of input.entries()) {
    const problem = problemOf(p, i)
    if (problem) return { error: problem }
    const { port, name, type, access, allow } = p as DeclaredPort
    if (names.has(name)) return { error: `port ${i} (${name}): the name ${name} is there twice` }
    if (numbers.has(port)) return { error: `port ${i} (${name}): the port ${port} is there twice` }
    names.add(name); numbers.add(port)
    ports.push({ port, name, type, ...(access !== undefined ? { access } : {}), ...(allow !== undefined ? { allow: parseAllow(allow.join(',')).allow } : {}) })
  }
  return { ports }
}

const dirOf = (name: string) => `${sandboxParent(name)}/${name}`

/**
 * The sandbox's declared ports; none when the file is missing or not a list. An entry not valid now (a rule a later
 * release added), or repeating a name or port, is left out alone: the others stay, and a Save keeps them.
 */
export function readPorts(name: string, dir: string = dirOf(name)): DeclaredPort[] {
  let text: string
  try { text = fs.readFileSync(path.join(dir, 'ports.json'), 'utf8') } catch { return [] }
  const { ports, left } = portsOfText(text)
  for (const why of left) console.warn(`[ports] ${name}: left out of ports.json: ${why}`)
  return ports
}

/** A ports.json's text as readPorts reads it, with why each entry left out was (a backup's, restored on another server). */
export function portsOfText(text: string | null): { ports: DeclaredPort[]; left: string[] } {
  let list: unknown
  try { list = JSON.parse(text ?? 'null') } catch { return { ports: [], left: text ? ['not JSON'] : [] } }
  if (!Array.isArray(list)) return { ports: [], left: list === null ? [] : ['not a list'] }
  const ports: DeclaredPort[] = [], left: string[] = []
  for (const p of list.slice(0, MAX_PORTS)) {
    const v = validatePorts([...ports, p])
    if ('ports' in v) ports.push(v.ports.at(-1)!)
    else left.push(v.error)
  }
  return { ports, left }
}

/** frpc's proxies for the ports, as foxglove's frpc.tmpl writes them for a published port: the gateway decides which -tcp address is offered. */
export function frpcInclude(instance: string, domain: string, ports: DeclaredPort[]): string {
  return ports.map(p => `[[proxies]]
name = "${instance}-${p.name}"
type = "http"
localIP = "127.0.0.1"
localPort = ${p.port}
customDomains = ["${instance}-${p.name}.${domain}"]

[[proxies]]
name = "${instance}.tcp-${p.port}"
type = "tcp"
localIP = "127.0.0.1"
localPort = ${p.port}
remotePort = ${p.port}
`).join('\n')
}

function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, text)
  fs.renameSync(tmp, file)
}

/**
 * Saves the list (ports.json) and frpc's include file (ports/p9m.toml, which the machine mounts at /etc/p9m/ports),
 * each by a rename: frpc never reads half a file. Instance and domain as at create (instance-name, APPS_DOMAIN).
 */
export function writePorts(name: string, ports: DeclaredPort[], deps: { dir?: string; instance?: string; domain?: string } = {}): void {
  const dir = deps.dir ?? dirOf(name)
  const instance = deps.instance ?? fs.readFileSync(path.join(dir, 'instance-name'), 'utf8').trim()
  const domain = deps.domain ?? appsDomain()
  fs.mkdirSync(path.join(dir, 'ports'), { recursive: true })
  writeAtomic(path.join(dir, 'ports', 'p9m.toml'), frpcInclude(instance, domain, ports))
  writeAtomic(path.join(dir, 'ports.json'), JSON.stringify(ports, null, 2) + '\n')
}

/** Each port as the container a labelled app would be, so app links, TCP addresses, access and the Hub read them as they read labels. */
export function declaredContainers(ports: DeclaredPort[]): InnerContainer[] {
  return ports.map(p => ({
    Names: [`/${p.name}`],
    Labels: {
      'com.docker.compose.service': p.name,
      'p9m.subdomain': p.name,
      ...(p.access ? { 'p9m.access': p.access } : {}),
      ...(p.allow?.length ? { 'p9m.allow': p.allow.join(',') } : {}),
      ...(p.type === 'tcp' ? { 'p9m.tcp': 'true' } : {}),
    },
    Ports: [{ IP: '0.0.0.0', PrivatePort: p.port, PublicPort: p.port, Type: 'tcp' }],
  }))
}
