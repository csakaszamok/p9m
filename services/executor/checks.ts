import { canAccess } from '../canAccess'
import type { HostMount } from '../hostMounts'
import type { Principal } from '../principal'
import type { Limits } from '../resources'
import { SANDBOX_NAME } from '../sandboxPaths'
import { ExecutorError } from './errors'
import type { Executor, OpIn, OpName } from './ops'
import type { Caller, SystemCaller, SystemTask } from './types'
import { OP_SCHEMAS } from './wire'

/**
 * The executor's own checks, once it is known who the caller is (server.ts, proof.ts): the shape of what it is given, what a system task may do,
 * whose sandbox it is, and what may never be done to the host. The web checks all of this too: these are for a web that
 * was broken into, which may send anything it likes but cannot make the executor do what these refuse.
 */

export interface CheckDeps {
  /** Whose sandbox it is (its own folder's compose file); null: no such sandbox */
  ownerOf(name: string): string | null
  /** The runtimes a new sandbox may have: ALLOWED_RUNTIMES that the image has */
  allowedRuntimes(): string[]
  /** The templates a new sandbox may come from */
  templates(): string[]
  /** What the host has */
  hostLimits(): Promise<Limits>
  /** How far a user may raise a sandbox's limits (SANDBOX_MAX_CPUS, SANDBOX_MAX_MEMORY) */
  userMax(): Limits
  /** HOST_MOUNT_ROOTS */
  mountRoots(): string[]
  /** The host folders the sandbox has mounted now */
  mountsNow(name: string): HostMount[]
}

/** A stream is no operation, but a system task may open one */
type Doing = OpName | 'shell'

/** What each system task may do: what it calls today (services/*: systemCaller), nothing more */
export const SYSTEM_OPS: Record<SystemTask, readonly Doing[]> = {
  'deep-sleep': ['sandboxes.list', 'sandbox.state', 'sandbox.deepSleep'],
  // sandbox.start: a never-sleep sandbox stopped by something else is started again (sessionWatch.ts)
  'session-watch': ['sandboxes.list', 'sandbox.state', 'sandbox.start', 'timers.keepPrune', 'timers.restartCompanions'],
  'lock-watch': ['sandboxes.list', 'timers.enforceLock'],
  wake: ['sandboxes.list', 'sandbox.state', 'sandbox.busy', 'sandbox.start', 'sandbox.wake', 'sandbox.wakeEnded', 'claudeCode.keys', 'claudeCode.up', 'egress.change'],
  tcp: ['sandbox.state', 'sandbox.busy', 'sandbox.start', 'shell'],
  egress: ['host.info', 'egress.change', 'egress.ping', 'egress.gatewayStarted', 'egress.ready', 'egress.setRanges', 'egress.applyAll'],
  access: ['sandboxes.list', 'sandbox.state', 'claudeCode.keys', 'sandbox.setAuthorizedKeys'],
  audit: ['audit.drain', 'audit.event'],
  backup: ['backup.config', 'backup.run', 'sandbox.resume'],
  disk: [],
  hub: ['sandboxes.list'],
  quota: ['sandboxes.list'],
  summary: ['host.info', 'sandboxes.list', 'sandbox.state', 'sandbox.usage', 'sandbox.disk'],
  'web-start': ['host.info', 'host.webNetworks'],
  events: ['events.drain', 'sandbox.quiet', 'sandbox.removalDone', 'sandbox.removalPending'],
  // What a sandbox showed when it last ran, kept in its folder (the web cannot write there): lastSeen.ts
  'last-seen': ['sandbox.remember'],
}

/**
 * Who may ask for an operation, besides the system tasks SYSTEM_OPS names:
 * named: whoever reaches that sandbox (canAccess); names: each of them; list: answered with only those;
 * open: anyone signed in (the handler decides, or nothing of anyone's is in it); create: see checkCreate;
 * admin: the admin only; system: Purgatorium only
 */
type Who = 'named' | 'names' | 'list' | 'open' | 'create' | 'admin' | 'system'

export const ACCESS: Record<OpName, Who> = {
  'host.info': 'open',
  'host.webNetworks': 'admin',

  'sandboxes.list': 'list',
  'sandbox.state': 'named',
  'sandbox.busy': 'named',
  'sandbox.stats': 'named',
  'sandbox.usage': 'names',
  'sandbox.disk': 'names',
  'sandbox.lastPrune': 'named',
  'sandbox.remember': 'system',

  'sandbox.start': 'named',
  'sandbox.wake': 'system',
  'sandbox.wakeEnded': 'system',
  'sandbox.stop': 'named',
  'sandbox.restart': 'named',
  'sandbox.resume': 'named',
  'sandbox.deepSleep': 'named',
  'sandbox.create': 'create',
  'sandbox.created': 'named',
  'sandbox.remove': 'named',

  'timers.enforceLock': 'system',
  'timers.restartCompanions': 'system',
  'timers.keepPrune': 'system',

  'sandbox.setLimits': 'named',
  'sandbox.setSleep': 'named',
  'sandbox.setDiskLimit': 'named',
  'sandbox.setMounts': 'admin',

  'sandbox.setAuthorizedKeys': 'named',
  'sandbox.addExtraKey': 'named',
  'sandbox.createGeneratedKey': 'named',
  'claudeCode.keys': 'named',
  'dockerKeys.rotate': 'named',
  'copyConsent.set': 'named',
  'copyConsent.take': 'admin',
  'claudeLogin.forget': 'named',
  'claudeLogin.refresh': 'named',

  'sandbox.setAppNames': 'named',
  'sandbox.setPorts': 'named',
  'sandbox.lock': 'named',
  'sandbox.unlock': 'named',

  'files.list': 'named',
  'files.readText': 'named',
  'files.mkdir': 'named',
  'files.remove': 'named',
  'claudeCode.up': 'named',

  'egress.change': 'named',
  'egress.dropped': 'named',
  'egress.ping': 'system',
  'egress.gatewayStarted': 'system',
  'egress.ready': 'system',
  'egress.setRanges': 'admin',
  'egress.applyAll': 'admin',

  // The backup handlers check the caller themselves (services/backup/access.ts, mayBackup) and answer with their own
  // refusals, which the routes show: a restore may be of a deleted sandbox's backup, or of another's with their
  // permission; a job is its owner's, and its sandbox the job's. A brief checks nothing itself: whoever reaches it
  'backup.config': 'open',
  'backup.view': 'open',
  'backup.brief': 'named',
  'backup.overview': 'open',
  'backup.page': 'open',
  'backup.setSchedule': 'open',
  'backup.run': 'open',
  'backup.restore': 'open',
  'backup.restoreJob': 'open',
  'backup.restoreCreated': 'open',
  'backup.restoreCommit': 'open',
  'backup.restoreAbandon': 'open',

  'events.drain': 'system',
  'sandbox.removalDone': 'system',
  'sandbox.removalPending': 'system',
  'sandbox.quiet': 'system',

  'audit.drain': 'system',
  'audit.event': 'admin',
}

/** What only someone signed in in the browser may do: a token, which an agent has, lifts no lock and gives no permission */
const SESSION_ONLY: ReadonlySet<OpName> = new Set<OpName>(['sandbox.lock', 'sandbox.unlock', 'copyConsent.set'])

/** What goes over the socket besides the operations (server.ts) */
export const STREAM_OPS = ['sandbox.shell', 'sandbox.shellResize', 'sandbox.shellExit', 'sandbox.shellKill', 'files.download', 'files.upload'] as const
export type StreamOp = typeof STREAM_OPS[number]

/**
 * What a call must bring: user: a user's proof, or the name of a system task that may do it; system: a system task's
 * name; none: nothing (an open shell's random id is enough: it outlives the proof it was opened with)
 */
export type CallerClass = 'user' | 'system' | 'none'
const STREAM_CALLER: Record<StreamOp, CallerClass> = {
  'sandbox.shell': 'user', 'sandbox.shellResize': 'none', 'sandbox.shellExit': 'none', 'sandbox.shellKill': 'none',
  'files.download': 'user', 'files.upload': 'user',
}
/** undefined: no such operation, or one nobody has given a class (the server takes that for user) */
export function callerClass(op: string): CallerClass | undefined {
  if (Object.hasOwn(STREAM_CALLER, op)) return STREAM_CALLER[op as StreamOp]
  if (!Object.hasOwn(ACCESS, op)) return undefined
  return ACCESS[op as OpName] === 'system' ? 'system' : 'user'
}

/** A sandbox's own companions: never a shell's target, whatever its name looks like */
const COMPANION = /-(frps|egress|socat)$/

const isSystem = (c: Caller): c is SystemCaller => c.role === 'system'
const notFound = (name: string) => new Error(`Sandbox not found: ${name}`)
const refused = (rule: string) => new ExecutorError(403, rule)

async function defaults(inner: Executor): Promise<CheckDeps> {
  const [{ ownerOfSandbox }, { allowedRuntimes }, { listRuntimes }, { listTemplates }, { resourceDefaults }, { hostMountRoots, mountsOf }] = await Promise.all([
    import('../sandboxPaths'), import('../allowedRuntimes'), import('../runtimeLoader'), import('../templateLoader'), import('../resources'), import('../hostMounts'),
  ])
  const summary: SystemCaller = { sub: 'system', role: 'system', via: 'system', task: 'summary' }
  return {
    ownerOf: ownerOfSandbox,
    allowedRuntimes: () => {
      const image = listRuntimes().map(r => r.name)
      const allowed = allowedRuntimes()
      return allowed ? image.filter(r => allowed.includes(r.toLowerCase())) : image
    },
    templates: () => listTemplates().map(t => t.name),
    hostLimits: async () => (await inner.call(summary, 'host.info', { want: ['resources'] })).resources!,
    userMax: () => resourceDefaults().ceiling,
    mountRoots: () => hostMountRoots(),
    mountsNow: name => mountsOf(name),
  }
}

/** The executor with its own checks before every operation and stream */
export function checked(inner: Executor, given: Partial<CheckDeps> = {}): Executor {
  let deps: Promise<CheckDeps> | null = null
  const d = async (): Promise<CheckDeps> => ({ ...await (deps ??= defaults(inner)), ...given })

  /** It reaches that sandbox, and the sandbox is there: else it is not found (as for someone else's) */
  async function reach(p: Principal, name: string): Promise<void> {
    const owner = (await d()).ownerOf(name)
    if (owner === null || !canAccess(p, owner, name)) throw notFound(name)
  }

  async function withinLimits(p: Principal, limits: Partial<Limits>): Promise<void> {
    const deps = await d()
    const host = await deps.hostLimits()
    const max = p.role === 'admin' ? host : { cpus: Math.min(host.cpus, deps.userMax().cpus), memory: Math.min(host.memory, deps.userMax().memory) }
    if (limits.cpus !== undefined && limits.cpus > max.cpus) throw new ExecutorError(400, `limits.cpus: over ${p.role === 'admin' ? "the host's" : 'what a user may set'}`)
    if (limits.memory !== undefined && limits.memory > max.memory) throw new ExecutorError(400, `limits.memory: over ${p.role === 'admin' ? "the host's" : 'what a user may set'}`)
  }

  async function checkCreate(p: Principal, args: OpIn<'sandbox.create'>): Promise<void> {
    if (p.sandbox !== undefined) throw refused('a token for one sandbox makes none')
    if (p.role !== 'admin' && args.owner !== p.sub) throw refused('owner: only the admin makes a sandbox for someone else')
    const deps = await d()
    if (args.runtime !== undefined && !deps.allowedRuntimes().includes(args.runtime)) throw refused('runtime not allowed')
    if (args.template !== undefined && !deps.templates().includes(args.template)) throw refused('template not known')
    if (args.limits) await withinLimits(p, args.limits)
  }

  async function checkMounts(args: OpIn<'sandbox.setMounts'>): Promise<void> {
    const { cleanPath, sameMount, underRoot } = await import('../hostMounts')
    const deps = await d()
    const roots = deps.mountRoots()
    const has = deps.mountsNow(args.name)
    for (const [i, m] of args.mounts.entries()) {
      // One it has gives nothing new: another can be taken away beside it, also with other roots since
      if (has.some(sameMount(m))) continue
      // As text: the executor has none of the host's folders. Docker says whether it is there
      if (cleanPath(m.host) !== m.host || !underRoot(m.host, roots)) throw refused(`mounts[${i}].host: not a folder that may be mounted`)
      if (cleanPath(m.target) !== m.target) throw refused(`mounts[${i}].target: not a path that may be used`)
    }
  }

  /** Throws unless the caller may do it; what it was given is checked to be of its shape first */
  async function allow<K extends OpName>(caller: Caller, op: K, args: OpIn<K>): Promise<void> {
    const shape = OP_SCHEMAS[op](args, 'args')
    if (!shape.ok) throw new ExecutorError(400, shape.rule)
    if (isSystem(caller)) {
      if (!SYSTEM_OPS[caller.task]?.includes(op)) throw refused(`system: ${caller.task} may not ${op}`)
      return
    }
    const p = caller
    const a = args as Record<string, unknown>
    switch (ACCESS[op]) {
      case 'system': throw refused(`only Purgatorium itself: ${op}`)
      case 'admin':
        if (p.role !== 'admin') throw refused(`the admin's only: ${op}`)
        if (typeof a.name === 'string') await reach(p, a.name)
        break
      case 'named': await reach(p, a.name as string); break
      case 'names': for (const n of a.names as string[]) await reach(p, n); break
      case 'list': break
      case 'create': await checkCreate(p, args as OpIn<'sandbox.create'>); break
      case 'open': break
    }
    if (SESSION_ONLY.has(op) && p.via !== 'session') throw refused(`only from a browser session: ${op}`)
    if (op === 'sandbox.setLimits') await withinLimits(p, (args as OpIn<'sandbox.setLimits'>).limits)
    if (op === 'sandbox.setMounts') await checkMounts(args as OpIn<'sandbox.setMounts'>)
  }

  /** A list has only what the caller reaches */
  async function only<T extends { name: string; owner?: string }>(p: Principal, list: T[]): Promise<T[]> {
    const deps = await d()
    return list.filter(s => { const owner = s.owner ?? deps.ownerOf(s.name); return owner !== null && canAccess(p, owner, s.name) })
  }

  async function streamTarget(caller: Caller, name: string, doing: 'shell' | 'files'): Promise<void> {
    if (typeof name !== 'string' || !SANDBOX_NAME.test(name) || COMPANION.test(name)) throw notFound(String(name).slice(0, 80))
    if (isSystem(caller)) {
      if (doing !== 'shell' || !SYSTEM_OPS[caller.task]?.includes('shell')) throw refused(`system: ${caller.task} may not ${doing === 'shell' ? 'open a shell' : 'reach files'}`)
      return
    }
    await reach(caller, name)
  }

  return {
    async call(caller, op, args, opts) {
      await allow(caller, op, args)
      const answer = await inner.call(caller, op, args, opts)
      if (op === 'sandboxes.list' && !isSystem(caller)) return only(caller, answer as Array<{ name: string; owner?: string }>) as never
      return answer
    },
    async shell(caller, name, size) {
      await streamTarget(caller, name, 'shell')
      return inner.shell(caller, name, size)
    },
    async download(caller, name, path) {
      await streamTarget(caller, name, 'files')
      return inner.download(caller, name, path)
    },
    async upload(caller, name, path, data) {
      await streamTarget(caller, name, 'files')
      return inner.upload(caller, name, path, data)
    },
  }
}
