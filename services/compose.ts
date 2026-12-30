import { exec, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'
import yaml from 'js-yaml'
import { assertNotHeld, holdIn } from './hold'
import { assertNotSealed } from './lock'
import { BESIDE_USERS, withBesideUsers } from './besideUsers'
import { hasDocker } from './capabilities'
import { dockerode } from './dockerClient'
import { NO_DOCKER } from './noDocker'
import { assertEnvoyFile } from './egress/envoyFile'
import { readNote, removeNote, wasOf, writeNote, type Note } from './egress/moveNote'
import { EGRESS_FILE } from './egress/state'
import { hostFolderWords } from './hostMounts'
import { turns } from './inTurn'
import { startWords } from './mountRefusal'
import { assertFilesThere, usesSystemVolume } from './composeFiles'
import { notMadeAgain, assertMadeAgain } from './executor/notMadeAgain'
import { remadeAsleep } from './executor/remadeAsleep'
import { refuseIfRemoving } from './removing'
import { readSandboxFileIfAny, rewriteSandboxFile } from './sandboxFs'

const execAsync = promisify(exec)

/** For what a user waits for, whose first start may pull big images. Never none: a Docker that hangs would keep whatever waits for it, for good */
const LONGEST_MS = 60 * 60_000

const tooLong = (what: string, ms: number) => new Error(`${what} did not end within ${ms >= 60_000 ? `${Math.round(ms / 60_000)} minutes` : `${ms} ms`}: Docker may hang`)

/** input: its stdin; said: each piece of its stderr as it comes */
interface CommandIO { input?: string; said?: (text: string) => void }

async function within(cmd: string, ms: number, { input, said }: CommandIO = {}): Promise<{ stdout: string; stderr: string }> {
  const work = execAsync(cmd, { timeout: ms })
  if (said) work.child?.stderr?.on('data', piece => said(String(piece)))
  if (input !== undefined) {
    work.child?.stdin?.on('error', () => {}) // it ended before it read all: its exit says why
    work.child?.stdin?.end(input)
  }
  try { return await work } catch (err) {
    if ((err as { killed?: boolean }).killed) throw tooLong(cmd, ms)
    throw err
  }
}

async function run(cmd: string, ms = LONGEST_MS, io?: CommandIO): Promise<void> {
  const { stderr } = await within(cmd, ms, io)
  if (stderr) process.stderr.write(stderr)
}

/** Starts under way, per compose file (its resolved path: the callers build it in more than one way) */
const starts = new Map<string, Set<Promise<void>>>()
/** Of those, what goes on after its composeUp has answered (UpOptions.beforeSocat); none of them fails */
const afterAnswer = new WeakSet<Promise<void>>()

/** Everything that starts a sandbox's containers goes through here: refused while it is held (HeldError), once it is
 * locked and asleep (LockedError), when it has a gateway whose Envoy file is not a regular file (assertEnvoyFile), and
 * when a file its containers mount is not there (assertFilesThere). later: takes what this does not wait for; it counts
 * as a start under way until it ends. */
async function startUnlessHeld(composePath: string, start: (later: (rest: Promise<void>) => void) => Promise<void>): Promise<void> {
  assertNotSealed(composePath)
  assertNotHeld(composePath)
  assertEnvoyFile(composePath)
  assertFilesThere(composePath)
  const key = path.resolve(composePath)
  const underWay = starts.get(key) ?? new Set<Promise<void>>()
  starts.set(key, underWay)
  const over = (p: Promise<void>) => { underWay.delete(p); if (!underWay.size) starts.delete(key) }
  // Called while the start itself is still in there: the set is the one in the map
  const later = (rest: Promise<void>) => {
    const p: Promise<void> = rest.finally(() => over(p))
    afterAnswer.add(p)
    underWay.add(p)
  }
  // A sysbox-vm sandbox's system folders stand on volumes of their own (systemBase.ts): there, kept, and where the file says
  const p = usesSystemVolume(path.dirname(composePath)) ? import('./executor/systemBase').then(m => m.systemReady(path.basename(path.dirname(composePath)))).then(() => start(later)) : start(later)
  underWay.add(p)
  try { await p } catch (err) {
    // A file or host folder it mounts is gone, or behind a link that leads out (Docker names only its own path of the
    // volume), or gVisor is not registered with Docker, or the kernel has no macvlan
    const { stderr, message } = err as { stderr?: unknown; message?: unknown }
    let said = startWords(`${stderr}\n${message}`)
    if (said) console.error(`[start] ${path.basename(path.dirname(composePath))}: ${said} (Docker: ${String(stderr || message).trim()})`)
    else try { said = hostFolderWords(`${message} ${stderr}`, fs.readFileSync(composePath, 'utf8')) } catch { /* no file to look in */ }
    throw said ? Object.assign(new Error(said, { cause: err }), { stderr: said }) : err
  } finally { over(p) }
}

/** Whether one is under way: its containers may be gone for a moment (composeUpService). */
export function startUnderWay(composePath: string): boolean { return starts.has(path.resolve(composePath)) }
/** The sandboxes of which one is under way, whoever asked for it: a migration takes no start claim */
export const startsNow = (): string[] => [...starts.keys()].map(p => path.basename(path.dirname(p)))

/** What a start that has answered still does ends first: nobody who stops the sandbox then can know of it. */
async function afterItsAnswer(composePath: string): Promise<void> {
  await Promise.all([...(starts.get(path.resolve(composePath)) ?? [])].filter(p => afterAnswer.has(p)))
}

/** So does one that began before its sandbox was held: either would bring containers up after the stop. */
async function startsBeforeStop(composePath: string): Promise<void> {
  if (holdIn(path.dirname(composePath))) await Promise.allSettled([...(starts.get(path.resolve(composePath)) ?? [])])
  else await afterItsAnswer(composePath)
}

/** For composeUp: `run` passes the command's stderr on, `out` gives its stdout; the other two ask Docker's API. */
export interface ComposeShell {
  run(cmd: string, io?: CommandIO): Promise<void>
  out(cmd: string): Promise<string>
  /** The ids of the project's containers, by service */
  containers(project: string): Promise<Map<string, string[]>>
  start(id: string): Promise<void>
}

/** What a composeUp is asked for besides */
export interface UpOptions {
  /** What is done with the containers (their ids, by service) once they are there, before the first starts; not when compose is left to start them */
  made?: (ids: Map<string, string[]>) => Promise<void>
  /** It ends without waiting for socat, which starts last: the web addresses need it, and what the sandbox asks of Purgatorium (the
   *  registry and its caches). One that fails is in the log */
  beforeSocat?: boolean
  /** Told at the end of each of its steps, for the log */
  lap?: (step: string) => void
}

/** Docker's API for composeUp: a `docker` command costs a process and its start each time */
export function apiShell(ms: number, docker: () => ReturnType<typeof dockerode> = dockerode): Pick<ComposeShell, 'containers' | 'start'> {
  const inTime = async <T>(what: string, work: Promise<T>): Promise<T> => {
    let timer: NodeJS.Timeout | undefined
    try { return await Promise.race([work, new Promise<never>((_, no) => { timer = setTimeout(() => no(tooLong(what, ms)), ms) })]) } finally { clearTimeout(timer) }
  }
  return {
    async containers(project) {
      const list = await inTime(`The list of ${project}'s containers`, docker().listContainers({ all: true, filters: { label: [`com.docker.compose.project=${project}`, 'com.docker.compose.oneoff=False'] } }))
      const ids = new Map<string, string[]>()
      for (const { Id, Labels } of list) {
        const service = Labels['com.docker.compose.service']
        if (service) ids.set(service, [...ids.get(service) ?? [], Id])
      }
      return ids
    },
    async start(id) {
      try { await inTime(`The start of container ${id.slice(0, 12)}`, docker().getContainer(id).start()) } catch (err) {
        const { statusCode, json } = err as { statusCode?: number; json?: { message?: unknown } }
        if (statusCode === 304) return // it runs already
        if (typeof json?.message !== 'string') throw err
        // As the docker command says it: what reads a failed start looks in stderr
        const said = `Error response from daemon: ${json.message}`
        throw Object.assign(new Error(said, { cause: err }), { stderr: said })
      }
    },
  }
}

/** Each command of it ends within this time, or fails */
export const shellWithin = (ms: number): ComposeShell => ({
  run: (cmd, io) => run(cmd, ms, io),
  async out(cmd) {
    const { stdout, stderr } = await within(cmd, ms)
    if (stderr) process.stderr.write(stderr)
    return stdout
  },
  ...apiShell(ms),
})
const shell = shellWithin(LONGEST_MS)

/** What compose makes of this text as the file of that folder: every default and variable filled in. Nothing is asked of Docker */
export async function composeConfig(text: string, dir: string): Promise<unknown> {
  const work = promisify(execFile)('docker', ['compose', '--project-directory', dir, '-f', '-', 'config', '--format', 'json'], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 })
  work.child.stdin?.on('error', () => {}) // it ended before it read all: its exit says why
  work.child.stdin?.end(text)
  try { return JSON.parse((await work).stdout) } catch (err) {
    const said = (err as { stderr?: string }).stderr?.trim().split('\n').pop()
    throw new Error(`docker compose cannot read its docker-compose.yml: ${said || (err instanceof Error ? err.message : err)}`)
  }
}

/**
 * The file of an earlier release says no user for frps and socat, and docker-filter refuses to make them so: which of
 * them, the text as it is and as it is to be; null when there is nothing to change. only: just that service.
 */
function besideAsNow(composePath: string, only?: string): { services: string[]; before: string; after: string } | null {
  let before: string, doc: unknown
  try { before = fs.readFileSync(composePath, 'utf8'); doc = yaml.load(before) } catch { return null } // compose says what is wrong with it
  const services = isObj(doc) ? withBesideUsers(doc.services, only) : []
  return services.length ? { services, before, after: yaml.dump(doc, { lineWidth: -1 }) } : null
}

/**
 * Makes the project's containers (make) from a file that has those users. By its file alone nobody could tell that an
 * old container is still there: until make is done they are noted as a renewal still to be made (egress/renew.ts),
 * which the next start makes. The note of a move stays: all its containers are made anew after it.
 */
async function withBesideAsNow(composePath: string, make: () => Promise<void>): Promise<void> {
  if (!besideAsNow(composePath)) return make()
  const dir = path.dirname(composePath)
  const list = await (await import('./docker')).projectContainers(path.basename(dir))
  // Read again, and no await from here to the write: a setting may have been saved meanwhile
  const now = besideAsNow(composePath)
  if (!now) return make()
  let noted = false
  if (list.some(c => now.services.includes(c.service))) {
    let prior: Note | null | undefined
    try { prior = readNote(dir) } catch { /* one that cannot be read is left alone */ }
    if (prior === null || prior?.renew) {
      const was = prior ?? { was: wasOf(list), compose: now.before, daemon: readSandboxFileIfAny(dir, 'daemon.json'), egress: readSandboxFileIfAny(dir, EGRESS_FILE) }
      writeNote(dir, { ...was, renew: [...new Set([...prior?.renew ?? [], ...now.services])] })
      noted = true
    }
  }
  rewriteSandboxFile(composePath, now.after)
  await make()
  if (noted) removeNote(dir)
}

/** The note, or undefined where it is not a renewal's to write: a move's, one that cannot be read */
function renewalNote(dir: string): Note | null | undefined {
  try { const note = readNote(dir); return note && !note.renew ? undefined : note } catch { return undefined }
}

const besideTurn = turns()

/**
 * Makes frps or socat anew (make), noted from before the old one goes until the new one is there: its file may be right
 * already, and then nothing else would tell that one is missing. The next look at the sandbox makes what is noted
 * (egress/renew.ts); one that reads the note while this is under way waits here for its turn.
 */
function whileNoted(composePath: string, service: string, runs: boolean, make: () => Promise<void>): Promise<void> {
  if (!(service in BESIDE_USERS)) return make()
  return besideTurn(path.resolve(composePath), async () => {
    const dir = path.dirname(composePath)
    refuseIfRemoving(path.basename(dir)) // it may have begun while this waited for its turn
    const prior = renewalNote(dir)
    if (prior !== undefined && !prior?.renew?.includes(service)) {
      let compose: string | null = null
      try { compose = fs.readFileSync(composePath, 'utf8') } catch { /* compose says what is wrong with it */ }
      if (compose !== null) writeNote(dir, { ...prior ?? { was: runs ? 'running' : 'stopped', compose, daemon: readSandboxFileIfAny(dir, 'daemon.json'), egress: readSandboxFileIfAny(dir, EGRESS_FILE) }, renew: [...prior?.renew ?? [], service] })
    }
    await make()
    const note = renewalNote(dir), renew = note?.renew?.filter(s => s !== service)
    if (note && renew?.length) writeNote(dir, { ...note, renew })
    else if (note) removeNote(dir)
  })
}

/**
 * Creates the sandbox's containers, then starts each as soon as the services it depends on have started; the others
 * at the same time. `docker compose up -d` started them one after another, ~1 s each, also those that wait for
 * nothing (frps after the sandbox, socat after frps): ~2 s of every create. A dependency that asks for more than a
 * start (service_healthy, service_completed_successfully) is left to compose.
 */
export function composeUp(composePath: string, pull: 'always' | 'missing' | 'never' = 'missing', sh: ComposeShell = shell, o: UpOptions = {}): Promise<void> {
  return startUnlessHeld(composePath, later => withBesideAsNow(composePath, () =>
    upInParallel(composePath, pull, sh, o, later).catch(err => afterLostMount(composePath, err, () => sh.run(allAnew(composePath))))))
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

const parsed = (text: string): unknown => { try { return JSON.parse(text) } catch { return null } }

/** What composeUp has to know of a file: its project, and which service waits for which */
interface Plan { project: string; deps: Map<string, string[]> }

/** The same as compose makes of a name; of another one only compose knows what it becomes */
const PROJECT = /^[a-z0-9][a-z0-9_-]*$/

/** What makes a service wait for another, or be left out, without a word in depends_on: compose works that out */
const asksCompose = (s: Record<string, unknown>): boolean =>
  ['extends', 'links', 'volumes_from', 'profiles'].some(k => s[k] !== undefined) || ['network_mode', 'ipc', 'pid', 'uts'].some(k => String(s[k]).startsWith('service:'))

/** Read from the file itself, which saves a start of compose (0.1-0.5 s). Null: compose is asked */
function planInFile(composePath: string): Plan | null {
  // It goes before the file's own name
  if (process.env.COMPOSE_PROJECT_NAME) return null
  let doc: unknown
  try { doc = yaml.load(fs.readFileSync(composePath, 'utf8')) } catch { return null }
  if (!isObj(doc) || doc.include !== undefined || !isObj(doc.services) || Object.values(doc.services).some(s => isObj(s) && asksCompose(s))) return null
  const project = doc.name ?? path.basename(path.dirname(path.resolve(composePath)))
  const deps = startDependencies(doc)
  return typeof project === 'string' && PROJECT.test(project) && deps?.size ? { project, deps } : null
}

/** The same from `docker compose config`, which refuses a file that `up` would refuse */
async function planFromCompose(file: string, sh: ComposeShell): Promise<Plan | null> {
  const config = parsed(await sh.out(`${file} config --format json`))
  const deps = startDependencies(config)
  return deps && isObj(config) && typeof config.name === 'string' ? { project: config.name, deps } : null
}

/** Whether it starts only after the other, by however many between them (there is no cycle: startDependencies) */
const waitsFor = (deps: Map<string, string[]>, service: string, other: string): boolean =>
  (deps.get(service) ?? []).some(d => d === other || waitsFor(deps, d, other))

/** On top of the sandbox's file, as a second one: the same services, none of which waits for another */
const withoutOrder = (deps: Map<string, string[]>): string =>
  `services: {${[...deps.keys()].map(s => `${JSON.stringify(s)}: {depends_on: !reset null}`).join(', ')}}\n`

/** Tells from what an `up --no-start` says how far it is: its first word, and its first container (an image it pulls comes before) */
function stepsOfMaking(lap: (step: string) => void): (text: string) => void {
  let told = 0, line = ''
  return text => {
    if (told === 0) { told = 1; lap('compose') }
    if (told === 1 && /\bContainer \S+ \S/.test(line += text)) { told = 2; lap('network and volumes') }
    line = line.slice(line.lastIndexOf('\n') + 1)
  }
}

async function upInParallel(composePath: string, pull: 'always' | 'missing' | 'never', sh: ComposeShell, { made, beforeSocat, lap }: UpOptions, later: (rest: Promise<void>) => void): Promise<void> {
  const file = `docker compose -f "${composePath}"`
  const inFile = planInFile(composePath)
  const plan = inFile ?? await planFromCompose(file, sh)
  if (!plan) return sh.run(`${file} up -d --pull ${pull}`)
  const { deps } = plan
  // Compose reads the whole file here, and refuses a wrong one before it makes anything. It makes a container only once
  // those it depends on are made, ~0.3 s each, though the order matters at their start alone, which is ours below: it
  // is told of none. What it compares later (its config hash) leaves depends_on out, so it makes none of them anew
  await sh.run(`${file}${inFile ? ' -f -' : ''} up --no-start --pull ${pull}`, { input: inFile ? withoutOrder(deps) : undefined, said: lap && stepsOfMaking(lap) })
  lap?.('containers')
  const ids = await sh.containers(plan.project)
  // A service the list leaves out would stay down unnoticed: compose starts what is there, or says what is wrong
  if ([...deps.keys()].some(s => !ids.has(s))) return sh.run(`${file} up -d --pull ${pull}`)
  await made?.(ids)
  // socat after the sandbox, for the CPU: only the web addresses need it, which come later than SSH and Docker. A
  // sandbox that does not start does not keep it down
  const socatLast = deps.has('socat') && deps.has('sandbox') && !waitsFor(deps, 'sandbox', 'socat')
  const started = new Map<string, Promise<void>>()
  const start = (service: string): Promise<void> => {
    let p = started.get(service)
    if (!p) {
      const own = Promise.all((deps.get(service) ?? []).map(start))
      p = (socatLast && service === 'socat' ? own.then(() => start('sandbox').catch(() => {})) : own).then(async () => { for (const id of ids.get(service)!) await sh.start(id) })
      started.set(service, p)
    }
    return p
  }
  // allSettled: every start ends before the first failure is passed on, so none runs on after the call
  const alone = beforeSocat && socatLast
  const results = await Promise.allSettled([...deps.keys()].filter(s => !alone || s !== 'socat').map(start))
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
  lap?.('starts')
  if (alone) {
    const socat = start('socat').catch(err => console.error(`[start] ${plan.project}: its socat did not start, so its web addresses do not answer yet; it is tried again within minutes while the sandbox runs: ${messageOf(err)}`))
    if (failed) await socat
    else later(socat)
  }
  if (failed) throw failed.reason
}

/**
 * (Re)creates one service after its config changed; `start: false` leaves it stopped. Other services are not touched.
 * Removed first: compose's own recreate makes the new container under a temporary name (<id>_<name>), which Sablier
 * puts into the sandbox's group, and a wake then fails ("No such container") until Sablier reconciles a minute later.
 */
export async function composeUpService(composePath: string, service: string, start: boolean, exec: (cmd: string) => Promise<void> = run): Promise<void> {
  const recreate = () => whileNoted(composePath, service, start, async () => {
    await afterItsAnswer(composePath)
    await exec(`docker compose -f "${composePath}" rm -s -f "${service}"`)
    // Once the old one is gone, and only this one: the file is not newer than a container that is there
    const now = besideAsNow(composePath, service)
    if (now) rewriteSandboxFile(composePath, now.after)
    await exec(`docker compose -f "${composePath}" up ${start ? '-d' : '--no-start'} --no-deps "${service}"`)
  })
  if (!start) { assertEnvoyFile(composePath); assertFilesThere(composePath) }
  if (start) await startUnlessHeld(composePath, () => recreate().catch(err => afterLostMount(composePath, err, recreate)))
  else await (service === 'sandbox' ? remadeAsleep(path.dirname(composePath), recreate) : recreate())
}

/** (Re)creates the services whose config changed without starting them. */
export function composeCreate(composePath: string, exec: (cmd: string) => Promise<void> = run): Promise<void> {
  return startUnlessHeld(composePath, () => remadeAsleep(path.dirname(composePath), () => withBesideAsNow(composePath, () => exec(`docker compose -f "${composePath}" up --no-start`))))
}

/** One of its containers was removed since compose listed them, to be made anew (composeUpService): the others may run on */
const GONE_MEANWHILE = /No such container|is marked for removal|removal of container .* is already in progress/i

/** heldSince: for the hold of that time, which may be over once the starts under way have ended: then not at all. */
export async function composeStop(composePath: string, heldSince?: string, exec: (cmd: string) => Promise<void> = run): Promise<void> {
  await startsBeforeStop(composePath)
  if (heldSince !== undefined && holdIn(path.dirname(composePath))?.since !== heldSince) throw new Error('Not stopped: it is no longer held')
  const stop = () => exec(`docker compose -f "${composePath}" stop`)
  for (let again = 2; ; again--) {
    try { return await stop() } catch (err) {
      const { stderr, message } = err as { stderr?: unknown; message?: unknown }
      if (!again || !GONE_MEANWHILE.test(`${message}\n${stderr}`)) throw err
    }
  }
}

/**
 * Kata runtime-rs's shim failing on a socket file an earlier VM of the same container ID left: its shim-monitor.sock
 * under /run/kata/<id> (the shim panics with "Address in use" once the VM is up, and containerd says "ttrpc: closed";
 * Kata #14014), or its own socket under /run/containerd/s (Kata #14103). Either fails every later start of that
 * container.
 */
export const KATA_STALE_SOCKET = /failed to create shim task: ttrpc: closed|failed to start shim:[\s\S]*Address in use/

/**
 * sysbox-fs makes a mount for each container that starts, and can take it for failed although it was made: its reaper
 * of ended processes was faster than the wait for the mount's helper (0.7.2; likelier the more sandboxes run). The mount
 * stays, so every later start of that container ID fails too. A new container may meet it at its first start.
 */
export const SYSBOX_LOST_MOUNT = /failed to pre-register container with sysbox-fs:[^\n]*Initialization error for container-id/

const allAnew = (composePath: string) => `docker compose -f "${composePath}" up -d --force-recreate --pull never`
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err))

/** Makes containers anew once after a start of them failed so (why); not when it was held, locked or deleted since that began */
async function madeAnewOnce(composePath: string, why: string, make: () => Promise<void>): Promise<void> {
  assertNotSealed(composePath)
  assertNotHeld(composePath)
  refuseIfRemoving(path.basename(path.dirname(composePath)))
  console.warn(`[compose] ${composePath}: ${why}, recreating its containers`)
  await make()
}

const LOST_MOUNT_SAID = 'sysbox-fs lost its mount for a container'

/** For a start that made its containers itself */
async function afterLostMount(composePath: string, err: unknown, make: () => Promise<void>): Promise<void> {
  if (!SYSBOX_LOST_MOUNT.test(messageOf(err)) || notMadeAgain(path.basename(path.dirname(composePath)))) throw err
  await madeAnewOnce(composePath, LOST_MOUNT_SAID, make)
}

/**
 * Starts a stopped sandbox. Some failures stay with the container, however often it is asked: sysbox refuses one
 * after a failed start ("already pre-registered" with sysbox-fs) or a lost mount (SYSBOX_LOST_MOUNT), and Kata
 * runtime-rs's shim fails on a socket an earlier VM of that container ID left behind (KATA_STALE_SOCKET). Then its
 * containers are created anew, with new IDs. Its data is in volumes and stays.
 */
export function composeStart(composePath: string, exec: (cmd: string) => Promise<void> = run): Promise<void> {
  return startUnlessHeld(composePath, () => startOrRecreate(composePath, exec))
}

async function startOrRecreate(composePath: string, exec: (cmd: string) => Promise<void>): Promise<void> {
  try {
    await exec(`docker compose -f "${composePath}" start`)
  } catch (err) {
    const msg = messageOf(err)
    const why = /already pre-registered/.test(msg) ? 'sysbox refused to start it again'
      : SYSBOX_LOST_MOUNT.test(msg) ? LOST_MOUNT_SAID
      : KATA_STALE_SOCKET.test(msg) ? "Kata's shim failed on a socket an earlier VM left" : null
    if (!why) throw err
    const name = path.basename(path.dirname(composePath))
    if (notMadeAgain(name)) console.warn(`[compose] ${composePath}: ${why}, and its containers could not be made again`)
    assertMadeAgain(name)
    await madeAnewOnce(composePath, why, () => withBesideAsNow(composePath, () => exec(allAnew(composePath))))
  }
}

/** orphans: also the project's containers that the file no longer names (a service taken out of it, the egress gateway). */
export async function composeDown(composePath: string, { orphans = false, limitMs = LONGEST_MS, exec = run as (cmd: string, ms: number) => Promise<void> } = {}): Promise<void> {
  await startsBeforeStop(composePath)
  return exec(`docker compose -f "${composePath}" down${orphans ? ' --remove-orphans' : ''}`, limitMs)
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
 * Runs it, again a tenth of a second later while the sandbox's dockerd is starting (it answers ~1.5 s after its container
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
    await sleep(100)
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
