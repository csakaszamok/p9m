/**
 * The containers of a sandbox as the runtimes make them (runtimes/*.yaml): which services, each on its own image, the
 * image's own OCI runtime, and no command, user, rights or health check but the runtimes' own. A test makes the compose files
 * with the real code and holds the two together.
 *
 * Only Node's standard library: this runs in the docker-filter container, beside the Docker socket.
 */
import { BESIDE_CAP_DROP, BESIDE_SECURITY, BESIDE_USERS } from '../besideUsers'
import { OLD_IMAGES, repositoryOf, tagOf, type RuntimeService } from './images'
import { isEmpty, isObj, PROJECT, Refused, SERVICE, type Labels, type Obj } from './refused'

// Each is read by whoever finds its sandbox refused: a plain sentence, with why
export const SERVICE_RULE = 'a sandbox has only the containers sandbox, frps, socat, dns and egress'
export const IMAGE_RULE = "this image belongs to another of a sandbox's containers"
export const RUNTIME_RULE = 'an image runs only on the OCI runtime its runtime file gives it, or a sandbox could run with less isolation'
export const COMMAND_RULE = "a sandbox's containers run only the command, user and health check of the runtimes Purgatorium ships"
export const RIGHTS_RULE = 'frps and socat run as the user their runtime gives them, never as root, with no capability and no-new-privileges'
export const MOUNT_RULE = 'nothing is mounted over the programs of a container that runs on the host directly'
export const ENV_RULE = "a container that runs on the host directly has only the variables its runtime gives it, or one could name another program"
export const AUTH_RULE = "socat has one variable, the password Purgatorium made for frps, or its health check would run what is in it"

/** The OCI runtime by the tag's ending, for a tag no runtime file names: an older release's, or a removed file's */
const BY_KIND: Record<string, string> = { sysbox: 'sysbox-runc', 'sysbox-vm': 'sysbox-runc', kata: 'kata', gvisor: 'gvisor', qemu: 'runc' }
const kindOf = (tag: string): string | undefined => /^\d+(?:\.\d+)*-([a-z][a-z0-9-]*)$/.exec(tag)?.[1]

/** The OCI runtimes a sandbox's image may run on; Docker's default is runc */
export function runtimesOf(image: string, files: RuntimeService[]): string[] {
  const named = files.filter(f => f.service === 'sandbox' && repositoryOf(f.image) === repositoryOf(image))
  const exact = named.filter(f => f.image === image)
  if (exact.length) return exact.map(f => f.runtime)
  // With a digest Docker does not look at the tag, so the tag says nothing about the image
  const kind = image.includes('@') ? undefined : kindOf(tagOf(image))
  if (kind) {
    const same = named.filter(f => kindOf(tagOf(f.image)) === kind)
    if (same.length) return same.map(f => f.runtime)
    if (Object.prototype.hasOwnProperty.call(BY_KIND, kind)) return [BY_KIND[kind]]
  }
  // Another version of an image whose every runtime file agrees
  if (named.length && named.every(f => f.runtime === named[0].runtime)) return [named[0].runtime]
  // Not told by its name: never on runc, where root in the sandbox is the host's root
  return ['sysbox-runc', 'kata']
}

/** The services an image is for; none: an image only a container of the project has (a runtime file that is gone) */
const servicesOf = (image: string, files: RuntimeService[]): string[] => {
  const repository = repositoryOf(image)
  return [...files.filter(f => repositoryOf(f.image) === repository).map(f => f.service), ...(Object.prototype.hasOwnProperty.call(OLD_IMAGES, repository) ? [OLD_IMAGES[repository]] : [])]
}

interface Shape { entrypoint: string[]; cmds: string[][]; checks: string[][]; file?: string }

const relays = (name: string, ghcr: boolean) =>
  `trap 'exit 0' TERM; for r in 8080:${name}-frps:65080 7500:${name}-frps:65075 5000:p9m-registry-cache:5000 ${ghcr ? '5001:p9m-registry-cache-ghcr:5000 ' : ''}80:traefik:80 443:traefik:443; do socat TCP-LISTEN:\${r%%:*},fork,reuseaddr TCP:\${r#*:} & done; wait`
const TUNNEL_UP = 'a=http://$FRPS_API_AUTH@127.0.0.1:7500/api/proxy; wget -qO- $a/http | grep -q online || { wget -qO- $a/stcp | grep -q online && { [ -f /dev/shm/ready ] || touch /dev/shm/ready; [ $(( $(date +%s) - $(stat -c %Y /dev/shm/ready) )) -ge 15 ]; }; }'
/** Up to 0.12.2 */
const OLD_TUNNEL_UP = 'wget -qO- http://$FRPS_API_AUTH@127.0.0.1:7500/api/proxy/http | grep -q online'

/** The containers beside the sandbox. Every one is on the host's kernel, two of them on traefik-net */
const beside = (service: string, name: string): Shape | null => {
  switch (service) {
    case 'frps': return { entrypoint: [], cmds: [['-c', '/etc/frp/frps.toml']], checks: [], file: '/etc/frp/frps.toml' }
    case 'dns': return { entrypoint: [], cmds: [['-conf', '/etc/coredns/Corefile']], checks: [], file: '/etc/coredns/Corefile' }
    // Without the relay to ghcr.io's cache: 0.12.23 to 0.18.7. No migration rewrites it (nor the older health check),
    // so sandboxes made then still have it: both go when one does
    case 'socat': return {
      entrypoint: ['/bin/sh'], cmds: [['-c', relays(name, true)], ['-c', relays(name, false)]],
      checks: [['CMD-SHELL', TUNNEL_UP], ['CMD-SHELL', OLD_TUNNEL_UP]],
    }
    default: return null
  }
}

const same = (v: unknown, words: readonly string[]): boolean =>
  words.length === 0 ? isEmpty(v) : Array.isArray(v) && v.length === words.length && v.every((w, i) => w === words[i])

/** Where a qemu sandbox's container has the VM's files; the rest is the program that starts the VM */
const GUEST = '/vm/rootfs/'
const inGuest = (target: unknown): boolean => typeof target === 'string' && target.startsWith(GUEST) && !target.split('/').some(p => p === '..' || p === '.')

/** Every place something is mounted, with the field that says so. body: read already, so of a known shape */
function targetsOf(body: Obj, bindTarget: (bind: unknown) => unknown): { target: unknown; at: string }[] {
  const hc = isObj(body.HostConfig) ? body.HostConfig : {}
  return [
    ...(Array.isArray(hc.Binds) ? hc.Binds : []).map((b, i) => ({ target: bindTarget(b), at: `HostConfig.Binds[${i}]` })),
    ...(Array.isArray(hc.Mounts) ? hc.Mounts as Obj[] : []).map((m, i) => ({ target: m.Target, at: `HostConfig.Mounts[${i}]` })),
    ...(isObj(hc.Tmpfs) ? Object.keys(hc.Tmpfs) : isEmpty(hc.Tmpfs) ? [] : [null]).map(target => ({ target, at: 'HostConfig.Tmpfs' })),
    ...(isObj(body.Volumes) ? Object.keys(body.Volumes) : []).map(target => ({ target, at: 'Volumes' })),
  ]
}

/** p9m:<hex>, in every release (services/frpsApi.ts, services/executor/sandboxOps.ts): the health check has it unquoted */
const AUTH = /^FRPS_API_AUTH=p9m:[0-9a-f]{32}$(?!\n)/
/** What a value of the runtimes' variables is made of: a name, a number, a token. bash's arithmetic runs an a[$(…)] */
const PLAIN_VALUE = /^[\w.:/@+=, -]*$(?!\n)/

/** Variables by which a shell or the loader runs something else */
const PROGRAM_ENV = /^(PATH|ENV|BASH_ENV|SHELLOPTS|BASHOPTS|IFS|PS4|LD_.*|BASH_FUNC_.*)$/

/** A container of a sandbox, never the egress gateway (its own closed shape) nor a helper. Throws Refused. */
export function checkSandboxShape(body: Obj, labels: Labels, files: RuntimeService[], bindTarget: (bind: unknown) => unknown): void {
  const service = labels[SERVICE]
  const shape = beside(service, labels[PROJECT])
  if (service !== 'sandbox' && !shape) throw new Refused(SERVICE_RULE, `Labels.${SERVICE}`)
  const image = String(body.Image)
  const its = servicesOf(image, files)
  if (its.length && !its.includes(service)) throw new Refused(IMAGE_RULE, 'Image')
  const hc = isObj(body.HostConfig) ? body.HostConfig : {}
  const runtime = isEmpty(hc.Runtime) ? 'runc' : hc.Runtime
  if (!(shape ? ['runc'] : runtimesOf(image, files)).includes(runtime as string)) throw new Refused(RUNTIME_RULE, 'HostConfig.Runtime')

  if (!same(body.Entrypoint, shape?.entrypoint ?? [])) throw new Refused(COMMAND_RULE, 'Entrypoint')
  if (!(shape?.cmds ?? [[]]).some(cmd => same(body.Cmd, cmd))) throw new Refused(COMMAND_RULE, 'Cmd')
  const user = Object.prototype.hasOwnProperty.call(BESIDE_USERS, service) ? BESIDE_USERS[service] : null
  if (user === null) { if (!isEmpty(body.User)) throw new Refused(COMMAND_RULE, 'User') } else {
    if (body.User !== user) throw new Refused(RIGHTS_RULE, 'User')
    if (!same(hc.CapDrop, BESIDE_CAP_DROP)) throw new Refused(RIGHTS_RULE, 'HostConfig.CapDrop')
    if (!same(hc.SecurityOpt, BESIDE_SECURITY)) throw new Refused(RIGHTS_RULE, 'HostConfig.SecurityOpt')
  }
  // Docker runs a health check in the container too, with Shell when it is a text
  for (const field of ['WorkingDir', 'Shell']) if (!isEmpty(body[field])) throw new Refused(COMMAND_RULE, field)
  if (!isEmpty(body.Healthcheck)) {
    const test = isObj(body.Healthcheck) ? body.Healthcheck.Test : null
    if (!shape?.checks.some(check => same(test, check))) throw new Refused(COMMAND_RULE, 'Healthcheck')
  }

  // In sysbox, Kata and gVisor the container is the sandbox: its owner is root in it anyway
  if (runtime !== 'runc') return
  for (const { target, at } of targetsOf(body, bindTarget)) if (shape ? target !== shape.file : !inGuest(target)) throw new Refused(MOUNT_RULE, at)
  const env = isEmpty(body.Env) ? [] : body.Env
  if (service === 'socat') {
    if (!Array.isArray(env) || env.length !== 1 || typeof env[0] !== 'string' || !AUTH.test(env[0])) throw new Refused(AUTH_RULE, 'Env')
  } else if (shape ? !isEmpty(env) : !Array.isArray(env) || env.some(e => typeof e !== 'string' || PROGRAM_ENV.test(e.split('=')[0]) || !PLAIN_VALUE.test(e.slice(e.indexOf('=') + 1)))) throw new Refused(ENV_RULE, 'Env')
}
