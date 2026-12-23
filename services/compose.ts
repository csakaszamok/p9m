import { exec } from 'node:child_process'
import fs from 'node:fs'
import yaml from 'js-yaml'
import { dockerode } from './dockerClient'
import { promisify } from 'node:util'
import path from 'node:path'
import { assertNotHeld, holdIn } from './hold'
import { assertNotSealed } from './lock'
import { hasDocker } from './capabilities'
import { NO_DOCKER } from './noDocker'
import { assertEnvoyFile } from './egress/envoyFile'
import { notMadeAgain, assertMadeAgain } from './executor/notMadeAgain'

const execAsync = promisify(exec)

async function run(cmd: string): Promise<void> {
  const { stderr } = await execAsync(cmd)
  if (stderr) process.stderr.write(stderr)
}

/** Starts under way, per compose file (its resolved path: the callers build it in more than one way) */
const starts = new Map<string, Set<Promise<void>>>()

/** Everything that starts a sandbox's containers goes through here: refused while it is held (HeldError), once it is
 * locked and asleep (LockedError), and when it has a gateway whose Envoy file is not a regular file (assertEnvoyFile). */
async function startUnlessHeld(composePath: string, start: () => Promise<void>): Promise<void> {
  assertNotSealed(composePath)
  assertNotHeld(composePath)
  assertEnvoyFile(composePath)
  const key = path.resolve(composePath)
  const underWay = starts.get(key) ?? new Set<Promise<void>>()
  starts.set(key, underWay)
  const p = start()
  underWay.add(p)
  try { await p } finally {
    underWay.delete(p)
    if (!underWay.size) starts.delete(key)
  }
}

/** Whether one is under way: its containers may be gone for a moment (composeUpService). */
export function startUnderWay(composePath: string): boolean { return starts.has(path.resolve(composePath)) }

/** A start that began before its sandbox was held ends first: it would bring containers up after the stop. */
async function startsBeforeHold(composePath: string): Promise<void> {
  if (holdIn(path.dirname(composePath))) await Promise.allSettled([...(starts.get(path.resolve(composePath)) ?? [])])
}

/** A shell for composeUp: `run` passes the command's stderr on, `out` gives its stdout. */
export interface ComposeShell {
  run(cmd: string): Promise<void>
  out(cmd: string): Promise<string>
}

const shell: ComposeShell = {
  run,
  async out(cmd) {
    const { stdout, stderr } = await execAsync(cmd)
    if (stderr) process.stderr.write(stderr)
    return stdout
  },
}

/**
 * Creates the sandbox's containers, then starts each as soon as the services it depends on have started; the others
 * at the same time. `docker compose up -d` started them one after another, ~1 s each, also those that wait for
 * nothing (frps after the sandbox, socat after frps): ~2 s of every create. A dependency that asks for more than a
 * start (service_healthy, service_completed_successfully) is left to compose.
 */
export function composeUp(composePath: string, pull: 'always' | 'missing' | 'never' = 'missing', sh: ComposeShell = shell): Promise<void> {
  return startUnlessHeld(composePath, () => upInParallel(composePath, pull, sh))
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Each service's dependencies; null when one needs more than a start, or the file cannot be read as expected. */
export function startDependencies(config: unknown): Map<string, string[]> | null {
  if (!isObj(config) || !isObj(config.services)) return null
  const deps = new Map<string, string[]>()
  for (const [service, def] of Object.entries(config.services)) {
    if (!isObj(def)) return null
    const on = def.depends_on ?? {}
    if (Array.isArray(on)) { deps.set(service, on.map(String)); continue }
    if (!isObj(on)) return null
    for (const d of Object.values(on)) {
      const condition = isObj(d) ? d.condition ?? 'service_started' : null
      if (condition !== 'service_started') return null
    }
    deps.set(service, Object.keys(on))
  }
  for (const list of deps.values()) if (list.some(d => !deps.has(d))) return null
  // A cycle (compose refuses one anyway) would never start
  const done = new Set<string>(), on = new Set<string>()
  const acyclic = (s: string): boolean => {
    if (done.has(s)) return true
    if (on.has(s)) return false
    on.add(s)
    const ok = (deps.get(s) ?? []).every(acyclic)
    on.delete(s); done.add(s)
    return ok
  }
  return [...deps.keys()].every(acyclic) ? deps : null
}

/** `docker compose ps --format json`: one object per line (compose 2.21 on), or one array before. */
export function containersByService(text: string): Map<string, string[]> {
  const trimmed = text.trim()
  const rows: unknown[] = !trimmed ? [] : trimmed.startsWith('[') ? JSON.parse(trimmed) : trimmed.split('\n').filter(l => l.trim()).map(l => JSON.parse(l))
  const ids = new Map<string, string[]>()
  for (const r of rows) {
    if (!isObj(r) || typeof r.Service !== 'string' || typeof r.ID !== 'string' || !/^[0-9a-f]{12,64}$/.test(r.ID)) continue
    ids.set(r.Service, [...ids.get(r.Service) ?? [], r.ID])
  }
  return ids
}

const parsed = (text: string): unknown => { try { return JSON.parse(text) } catch { return null } }

/** MEASUREMENT ONLY (measure/create-3s): the same with one start of compose in place of three, and Docker's API in place of `docker start` */
async function upFast(composePath: string, pull: string, sh: ComposeShell): Promise<boolean> {
  const flags = fs.readFileSync('/app/services/.fast', 'utf8')
  // shares: the sandbox goes before what else the host does (in earnest: only until it is up)
  if (flags.includes('shares')) fs.writeFileSync(composePath, fs.readFileSync(composePath, 'utf8').replace(/^    cpus: .*$/m, '$&\n    cpu_shares: 4096'))
  const config = yaml.load(fs.readFileSync(composePath, 'utf8')) as { name?: string; services?: Record<string, { container_name?: string }> }
  const deps = startDependencies(config)
  if (!deps) return false
  // late: what only the web addresses need, after the sandbox
  if (flags.includes('late') && deps.has('socat') && !deps.get('sandbox')?.includes('socat')) deps.get('socat')!.push('sandbox')
  const name = path.basename(path.dirname(composePath)), t0 = performance.now(), steps: string[] = []
  const lap = (what: string) => steps.push(`${what}=${((performance.now() - t0) / 1000).toFixed(3)}`)
  await sh.run(`docker compose -f "${composePath}" up --no-start --pull ${pull}`)
  lap('containers made')
  const list = await dockerode().listContainers({ all: true, filters: { label: [`com.docker.compose.project=${config.name ?? name}`] } })
  const ids = new Map(list.map(c => [c.Labels['com.docker.compose.service'] ?? '', c.Id]))
  if ([...deps.keys()].some(s => !ids.has(s))) return false
  const started = new Map<string, Promise<void>>()
  const start = (service: string): Promise<void> => {
    let p = started.get(service)
    if (!p) {
      p = Promise.all((deps.get(service) ?? []).map(start)).then(async () => { await dockerode().getContainer(ids.get(service)!).start(); lap(`${service} started`) })
      started.set(service, p)
    }
    return p
  }
  const failed = (await Promise.allSettled([...deps.keys()].map(start))).find((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (failed) throw failed.reason
  console.log(`[steps] ${name} ${steps.join('; ')}`)
  return true
}

async function upInParallel(composePath: string, pull: 'always' | 'missing' | 'never', sh: ComposeShell): Promise<void> {
  if (fs.existsSync('/app/services/.fast')) {
    if (await upFast(composePath, pull, sh)) return
    console.log(`[steps] ${path.basename(path.dirname(composePath))} not fast=0`)
  }
  const file = `docker compose -f "${composePath}"`
  // A file that `config` refuses is an error, meant so: `up` would refuse it too
  const deps = startDependencies(parsed(await sh.out(`${file} config --format json`)))
  if (!deps) return sh.run(`${file} up -d --pull ${pull}`)
  await sh.run(`${file} up --no-start --pull ${pull}`)
  const ids = containersByService(await sh.out(`${file} ps -a --format json`))
  // A service the list leaves out would stay down unnoticed: compose starts what is there, or says what is wrong
  if ([...deps.keys()].some(s => !ids.has(s))) return sh.run(`${file} up -d --pull ${pull}`)
  const started = new Map<string, Promise<void>>()
  const start = (service: string): Promise<void> => {
    let p = started.get(service)
    if (!p) {
      p = Promise.all((deps.get(service) ?? []).map(start)).then(() => sh.run(`docker start ${ids.get(service)!.join(' ')}`))
      started.set(service, p)
    }
    return p
  }
  // allSettled: every start ends before the first failure is passed on, so none runs on after the call
  const results = await Promise.allSettled([...deps.keys()].map(start))
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (failed) throw failed.reason
}

/**
 * (Re)creates one service after its config changed; `start: false` leaves it stopped. Other services are not touched.
 * Removed first: compose's own recreate makes the new container under a temporary name (<id>_<name>), which Sablier
 * puts into the sandbox's group, and a wake then fails ("No such container") until Sablier reconciles a minute later.
 */
export async function composeUpService(composePath: string, service: string, start: boolean, exec: (cmd: string) => Promise<void> = run): Promise<void> {
  const recreate = async () => {
    await exec(`docker compose -f "${composePath}" rm -s -f "${service}"`)
    await exec(`docker compose -f "${composePath}" up ${start ? '-d' : '--no-start'} --no-deps "${service}"`)
  }
  if (!start) assertEnvoyFile(composePath)
  await (start ? startUnlessHeld(composePath, recreate) : recreate())
}

/** (Re)creates the services whose config changed without starting them. */
export function composeCreate(composePath: string): Promise<void> {
  return startUnlessHeld(composePath, () => run(`docker compose -f "${composePath}" up --no-start`))
}

/** heldSince: for the hold of that time, which may be over once the starts under way have ended: then not at all. */
export async function composeStop(composePath: string, heldSince?: string): Promise<void> {
  await startsBeforeHold(composePath)
  if (heldSince !== undefined && holdIn(path.dirname(composePath))?.since !== heldSince) throw new Error('Not stopped: it is no longer held')
  return run(`docker compose -f "${composePath}" stop`)
}

/**
 * Kata runtime-rs's shim failing on a socket file an earlier VM of the same container ID left: its shim-monitor.sock
 * under /run/kata/<id> (the shim panics with "Address in use" once the VM is up, and containerd says "ttrpc: closed";
 * Kata #14014), or its own socket under /run/containerd/s (Kata #14103). Either fails every later start of that
 * container.
 */
export const KATA_STALE_SOCKET = /failed to create shim task: ttrpc: closed|failed to start shim:[\s\S]*Address in use/

/**
 * Starts a stopped sandbox. Some failures stay with the container, however often it is asked: sysbox refuses one
 * after a failed start ("already pre-registered" with sysbox-fs), and Kata runtime-rs's shim fails on a socket an
 * earlier VM of that container ID left behind (KATA_STALE_SOCKET). Then its containers are created anew, with new IDs.
 * Its data is in volumes and stays.
 */
export function composeStart(composePath: string, exec: (cmd: string) => Promise<void> = run): Promise<void> {
  return startUnlessHeld(composePath, () => startOrRecreate(composePath, exec))
}

async function startOrRecreate(composePath: string, exec: (cmd: string) => Promise<void>): Promise<void> {
  try {
    await exec(`docker compose -f "${composePath}" start`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const why = /already pre-registered/.test(msg) ? 'sysbox refused to start it again'
      : KATA_STALE_SOCKET.test(msg) ? "Kata's shim failed on a socket an earlier VM left" : null
    if (!why) throw err
    const name = path.basename(path.dirname(composePath))
    if (notMadeAgain(name)) console.warn(`[compose] ${composePath}: ${why}, and its containers could not be made again`)
    assertMadeAgain(name)
    console.warn(`[compose] ${composePath}: ${why}, recreating its containers`)
    await exec(`docker compose -f "${composePath}" up -d --force-recreate --pull never`)
  }
}

/** orphans: also the project's containers that the file no longer names (a service taken out of it, the egress gateway). */
export async function composeDown(composePath: string, { orphans = false } = {}): Promise<void> {
  await startsBeforeHold(composePath)
  return run(`docker compose -f "${composePath}" down${orphans ? ' --remove-orphans' : ''}`)
}

/** A command run in a sandbox container (docker exec, no TTY): execRun in services/docker. */
export type SandboxExec = (name: string, cmd: string[], limits?: { maxBytes?: number; timeoutMs?: number }) => Promise<{ code: number; stdout: string; stderr: string }>

/**
 * docker compose on the sandbox's stack runs in the sandbox itself, on its own Docker (the file is its /inner): what a
 * compose text written by a user makes the CLI do (read a file, build, run a provider's program) happens in the
 * sandbox, never in the Purgatorium container, which holds the host's Docker socket. Nothing of the sandbox's
 * environment either: an unknown ${VAR} is empty, as it was.
 */
function innerComposeCmd(project: string, args: string[], seconds?: number, file = '/inner/docker-compose.yml'): string[] {
  return [...(seconds ? ['timeout', String(seconds)] : []), ...innerDockerCmd(['compose', '-f', file, '--project-name', project, ...args])]
}
/** The docker command in the sandbox, with none of its environment */
export const innerDockerCmd = (args: string[]): string[] => ['env', '-i', 'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'HOME=/root', 'docker', ...args]

type InnerOpts = { exec: SandboxExec; sleep?: (ms: number) => Promise<void> }

/**
 * Runs it, again every half second while the sandbox's dockerd is starting (it answers ~1.5 s after its container
 * starts, and the container may not be running yet); the result and how many tries it took.
 */
export async function runInner(name: string, cmd: string[], opts: InnerOpts): Promise<{ code: number; stdout: string; stderr: string; tries: number }> {
  if (!hasDocker(name)) throw new Error(NO_DOCKER)
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)))
  const deadline = Date.now() + 90000
  let tries = 0
  while (Date.now() < deadline) {
    tries++
    let r: { code: number; stdout: string; stderr: string }
    try { r = await opts.exec(name, cmd) } catch (err) {
      // e.g. 409 "container ... is not running" while it starts; a VM sandbox's p9m-vm-exec says "container is not
      // running" (exit 126) while its guest boots
      r = { code: -1, stdout: '', stderr: err instanceof Error ? err.message : String(err) }
    }
    // Exit 255 with nothing said: a VM sandbox's ssh to its guest dropped before the guest's sshd answered (p9m-vm-exec
    // passes ssh's 255 on and prints ssh's log only when there is one)
    const notYet = r.code !== 0 && (/Cannot connect to the Docker daemon|Is the docker daemon running|failed to connect to the docker API|container (\S+ )?is (not running|restarting)/i.test(r.stderr)
      || (r.code === 255 && !r.stderr.trim()))
    if (!notYet) return { ...r, tries }
    await sleep(500)
  }
  throw new Error("Timed out waiting for the sandbox's Docker to accept docker compose")
}

/** compose up of the sandbox's /inner stack (or another file of its /inner), in the sandbox; returns how many tries it took. */
export async function composeUpInner(name: string, project: string, opts: InnerOpts, file = '/inner/docker-compose.yml'): Promise<number> {
  const { code, stderr, tries } = await runInner(name, innerComposeCmd(project, ['up', '-d', '--pull', 'missing'], undefined, file), opts)
  if (code !== 0) {
    // Its last lines say what went wrong; the pull and build progress before them would only bury it
    const lines = stderr.split('\n').map(l => l.trim()).filter(l => l && !/Pulling|Waiting|Downloading|Extracting|Verifying|Download complete|Pull complete|Already exists/.test(l))
    throw new Error(lines.slice(-5).join('\n') || `docker compose up exited with ${code}`)
  }
  if (stderr) process.stderr.write(stderr)
  return tries
}
