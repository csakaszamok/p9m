import { canAccess, isAdmin } from '../canAccess'
import type { HostMount } from '../hostMounts'
import type { Principal } from '../principal'
import { clampToHost, type Limits } from '../resources'
import { SANDBOX_NAME } from '../sandboxPaths'
import { ExecutorError } from './errors'
import { followUpCaller, limitsOfJob, openCreate } from './followUp'
import type { Executor, OpIn, OpName } from './ops'
import { ADMINS_FACTS } from './inProcess/host'
import type { Caller, SystemCaller, SystemTask } from './types'
import { OP_SCHEMAS } from './wire'

/**
 * The executor's own checks, once it is known who the caller is (server.ts, proof.ts): the shape of what it is given, what a system task may do,
 * whose sandbox it is, and what may never be done to the host. The web checks all of this too: these are for a web that
 * was broken into, which may send anything it likes but cannot make the executor do what these refuse.
 */

/** A fact of the host asked for by name that is the admin's only */
const adminsFact = (op: OpName, args: unknown) => op === 'host.info' ? ADMINS_FACTS.find(f => (args as OpIn<'host.info'>).want?.includes(f)) : undefined

export interface CheckDeps {
  /** Whose sandbox it is (its own folder's compose file); null: no such sandbox */
  ownerOf(name: string): string | null
  /** It is there, and nobody's: a ready one of the pool */
  nobodys(name: string): boolean
  /** The runtimes a new sandbox may have: ALLOWED_RUNTIMES that the image has */
  allowedRuntimes(): string[]
  /** The templates a new sandbox may come from */
  templates(): string[]
  /** What the host has */
  hostLimits(): Promise<Limits>
  /** How far a user may raise a sandbox's limits (SANDBOX_MAX_CPUS, SANDBOX_MAX_MEMORY) */
  userMax(): Limits
  /** What a sandbox gets when nothing is asked for (SANDBOX_CPUS, SANDBOX_MEMORY) */
  defaultLimits(): Limits
  /** HOST_MOUNT_ROOTS */
  mountRoots(): string[]
  /** The host folders the sandbox has mounted now */
  mountsNow(name: string): HostMount[]
}

/**
 * What each system task may do: what it calls today (services/*: systemCaller), nothing more. Nobody signed in stands
 * behind these, so whoever holds the web may do all of them, to any sandbox: none may give a way into one (a shell, a
 * key, a file, a secret) or change whose it is, its limits or its data. What needs that needs a proof. SYSTEM_ARGS
 * narrows some further.
 */
export const SYSTEM_OPS: Record<SystemTask, readonly OpName[]> = {
  'deep-sleep': ['sandboxes.list', 'sandbox.state', 'sandbox.deepSleep'],
  // sandbox.start: a never-sleep sandbox stopped by something else is started again (sessionWatch.ts)
  'session-watch': ['sandboxes.list', 'sandbox.state', 'sandbox.start', 'timers.keepPrune', 'timers.restartCompanions', 'inner.working'],
  'lock-watch': ['sandboxes.list', 'timers.enforceLock'],
  wake: ['sandboxes.list', 'sandbox.state', 'sandbox.busy', 'sandbox.start', 'sandbox.wake', 'sandbox.wakeEnded', 'claudeCode.keys', 'claudeCode.up'],
  // dockerKeys.forGateway: only with p9m-login's word on a client certificate, and sealed: the web cannot read them
  tcp: ['sandbox.state', 'sandbox.busy', 'sandbox.start', 'inner.apps', 'dockerKeys.forGateway'],
  egress: ['egress.change', 'egress.ping', 'egress.gatewayStarted', 'egress.ready', 'egress.setRanges', 'egress.applyAll'],
  access: ['sandboxes.list', 'sandbox.state', 'inner.apps'],
  audit: ['audit.drain'],
  backup: ['backup.config'],
  disk: [],
  hub: ['sandboxes.list', 'inner.apps'],
  quota: ['sandboxes.list'],
  summary: ['host.info', 'sandboxes.list', 'archive.owners', 'storage.owners', 'sandbox.state', 'sandbox.usage', 'sandbox.disk'],
  'web-start': ['host.info', 'host.webNetworks'],
  events: ['events.drain', 'sandbox.quiet', 'sandbox.removalDone', 'sandbox.removalPending'],
  // What a sandbox showed when it last ran, kept in its folder (the web cannot write there): lastSeen.ts
  'last-seen': ['sandbox.remember'],
  // The end of what a person asked for with a proof, done as them, only while that job is open: followUp.ts
  'follow-up': ['sandbox.created', 'backup.restoreJob', 'backup.restoreCreated', 'backup.restoreCommit', 'backup.restoreAbandon', 'sandbox.create'],
  // A pull, for the scans and for public images; more only with a sandbox's password: registryToken.ts
  // registry.gone: whether anything is left under a name the web has scan records of, no more
  registry: ['registry.token', 'registry.gone'],
  // A key its owner removed, or a revoked token's, out of a sandbox it is still in: sandboxKeys.ts
  'ssh-keys': ['sandbox.setAuthorizedKeys', 'claudeCode.keys'],
}

const onlyLiveTokens = (a: OpIn<'claudeCode.keys'>) => a.add || a.move ? 'it may only take keys away' : null

/** Rules on what a system task may give; the text is the rule it breaks */
export const SYSTEM_ARGS: Partial<Record<SystemTask, Partial<Record<OpName, (args: never) => string | null>>>> = {
  // Whose tokens ended only: a key added would be a way in
  wake: { 'claudeCode.keys': onlyLiveTokens },
  'ssh-keys': { 'sandbox.setAuthorizedKeys': (a: OpIn<'sandbox.setAuthorizedKeys'>) => a.onlyRemove === true ? null : 'it may only take keys away', 'claudeCode.keys': onlyLiveTokens },
  'deep-sleep': { 'sandbox.deepSleep': (a: OpIn<'sandbox.deepSleep'>) => a.ifDue === true ? null : 'only when it is due (ifDue)' },
  egress: { 'egress.change': (a: OpIn<'egress.change'>) => 'expire' in a.change ? null : 'only expire' },
  // The handler gives no more than that either: refused here, it is seen in the audit log
  registry: { 'registry.token': (a: OpIn<'registry.token'>) => !a.password && (a.catalog || a.want.some(w => w.actions.some(x => x !== 'pull'))) ? 'without a password it may only pull' : null },
}

/** The first of SYSTEM_ARGS a system task breaks; for each of them: a start puts no other sandbox to sleep (whose, only its user can say) */
function systemRule(task: SystemTask, op: OpName, args: unknown): string | null {
  if (op === 'sandbox.start' && (args as OpIn<'sandbox.start'>).sleep !== undefined) return 'sleep: only a user puts another one to sleep'
  return SYSTEM_ARGS[task]?.[op]?.(args as never) ?? null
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
  'archive.owners': 'system',
  'storage.owners': 'system',
  // The handlers give each what is theirs, and a token deletes none (archives.ts)
  'archive.list': 'open',
  'archive.delete': 'open',
  'sandboxes.pause': 'admin',
  'sandboxes.resume': 'admin',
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
  'sandbox.setDiskLimit': 'admin',
  'sandbox.setMounts': 'admin',

  'sandbox.setAuthorizedKeys': 'named',
  'sandbox.addExtraKey': 'named',
  'sandbox.createGeneratedKey': 'named',
  'sandbox.generatedKey': 'named',
  'claudeCode.keys': 'named',
  'dockerKeys.rotate': 'named',
  // Whose sandbox it may be for, the handler reads from what p9m-login signed
  'dockerKeys.forGateway': 'system',
  'copyConsent.set': 'named',
  'copyConsent.take': 'admin',
  'claudeLogin.forget': 'named',
  'claudeLogin.refresh': 'named',

  'sandbox.setTitle': 'named',
  'sandbox.setAppNames': 'admin',
  'sandbox.setPorts': 'named',
  'sandbox.lock': 'named',
  'sandbox.unlock': 'named',

  'files.list': 'named',
  'files.readText': 'named',
  'files.mkdir': 'named',
  'files.remove': 'named',
  'claudeCode.up': 'named',

  'inner.apps': 'named',
  'inner.containers': 'named',
  'inner.volumes': 'named',
  'inner.working': 'system',
  'inner.keys': 'named',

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

  // Everyone gets what is theirs: the handler decides
  'registry.token': 'open',
  'registry.usage': 'named',
  'registry.gone': 'system',
  'names.removed': 'admin',
  'names.clear': 'admin',
  'names.forget': 'admin',

  'audit.drain': 'system',
  'audit.event': 'admin',
}

/** What only someone signed in in the browser may do: a token, which an agent has, lifts no lock and gives no permission */
const SESSION_ONLY: ReadonlySet<OpName> = new Set<OpName>(['sandbox.lock', 'sandbox.unlock', 'copyConsent.set'])

/** What only the admin's scripts beside the server do (scripts/pause.mjs): no browser stops everyone's sandboxes at once.
 * Here only sessions and people's tokens are kept out: ADMIN_TOKEN comes with the same `via` as those scripts. The route
 * tells the two apart and refuses it (byAdminScript, routes/pause.ts) */
const SCRIPT_ONLY: ReadonlySet<OpName> = new Set<OpName>(['sandboxes.pause', 'sandboxes.resume'])

/** What goes over the socket besides the operations (server.ts) */
export const STREAM_OPS = ['sandbox.shell', 'sandbox.shellResize', 'sandbox.shellExit', 'sandbox.shellKill', 'files.download', 'files.upload', 'inner.logs', 'inner.shell'] as const
export type StreamOp = typeof STREAM_OPS[number]

/**
 * What a call must bring: user: a user's proof, or the name of a system task that may do it; system: a system task's
 * name; none: nothing (an open shell's random id is enough: it outlives the proof it was opened with)
 */
export type CallerClass = 'user' | 'system' | 'none'
const STREAM_CALLER: Record<StreamOp, CallerClass> = {
  'sandbox.shell': 'user', 'sandbox.shellResize': 'none', 'sandbox.shellExit': 'none', 'sandbox.shellKill': 'none',
  'files.download': 'user', 'files.upload': 'user', 'inner.logs': 'user', 'inner.shell': 'user',
}
/** undefined: no such operation, or one nobody has given a class (the server takes that for user) */
export function callerClass(op: string): CallerClass | undefined {
  if (Object.hasOwn(STREAM_CALLER, op)) return STREAM_CALLER[op as StreamOp]
  if (!Object.hasOwn(ACCESS, op)) return undefined
  return ACCESS[op as OpName] === 'system' ? 'system' : 'user'
}

/** A sandbox's own companions: never a shell's target, whatever its name looks like */
const COMPANION = /-(frps|egress|socat|holder)$/

const isSystem = (c: Caller): c is SystemCaller => c.role === 'system'
const notFound = (name: string) => new Error(`Sandbox not found: ${name}`)
const refused = (rule: string) => new ExecutorError(403, rule)

async function defaults(inner: Executor): Promise<CheckDeps> {
  const [{ isNobodys, ownerOfSandbox }, { allowedRuntimes }, { listRuntimes }, { listTemplates }, { resourceDefaults }, { hostMountRoots, mountsOf }] = await Promise.all([
    import('../sandboxPaths'), import('../allowedRuntimes'), import('../runtimeLoader'), import('../templateLoader'), import('../resources'), import('../hostMounts'),
  ])
  const summary: SystemCaller = { sub: 'system', role: 'system', via: 'system', task: 'summary' }
  return {
    ownerOf: ownerOfSandbox,
    nobodys: isNobodys,
    allowedRuntimes: () => {
      const image = listRuntimes().map(r => r.name)
      const allowed = allowedRuntimes()
      return allowed ? image.filter(r => allowed.includes(r.toLowerCase())) : image
    },
    templates: () => listTemplates().map(t => t.name),
    hostLimits: async () => (await inner.call(summary, 'host.info', { want: ['resources'] })).resources!,
    userMax: () => resourceDefaults().ceiling,
    defaultLimits: () => resourceDefaults().limits,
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

  /** The pool's own sandboxes are not there for the web's tasks either: what they need the executor does by itself. A list just leaves them out */
  async function notNobodys(op: OpName, a: Record<string, unknown>): Promise<void> {
    if (ACCESS[op] === 'list') return
    const names = typeof a.name === 'string' ? [a.name] : Array.isArray(a.names) ? a.names as string[] : []
    if (!names.length) return
    const { nobodys } = await d()
    for (const n of names) if (nobodys(n)) throw notFound(n)
  }

  async function withinLimits(p: Principal, limits: Partial<Limits>): Promise<void> {
    const deps = await d()
    const host = await deps.hostLimits()
    const admin = isAdmin(p)
    const max = admin ? host : { cpus: Math.min(host.cpus, deps.userMax().cpus), memory: Math.min(host.memory, deps.userMax().memory) }
    if (limits.cpus !== undefined && limits.cpus > max.cpus) throw new ExecutorError(400, `limits.cpus: over ${admin ? "the host's" : 'what a user may set'}`)
    if (limits.memory !== undefined && limits.memory > max.memory) throw new ExecutorError(400, `limits.memory: over ${admin ? "the host's" : 'what a user may set'}`)
  }

  async function checkCreate(p: Principal, args: OpIn<'sandbox.create'>, followUp: boolean): Promise<void> {
    if (p.sandbox !== undefined) throw refused('a token for one sandbox makes none')
    if (!isAdmin(p) && args.owner !== p.sub) throw refused('owner: only the admin makes a sandbox for someone else')
    const deps = await d()
    if (args.runtime !== undefined && !deps.allowedRuntimes().includes(args.runtime)) throw refused('runtime not allowed')
    if (args.template !== undefined && !deps.templates().includes(args.template)) throw refused('template not known')
    // The server names a new sandbox. Only restore-backups.mjs, with the admin token, gives the name a backup has; a
    // restore as new's create is its follow-up, whose name followUp.ts pins to the job's
    if (args.rawName !== undefined && !followUp && !(isAdmin(p) && p.via === 'admin-token')) throw refused('rawName: the server names a new sandbox')
    if (args.mounts) {
      if (!isAdmin(p)) throw refused('mounts: only the admin mounts a host folder')
      await checkFolders(args.mounts, () => false)
    }
    if (args.limits) await withinLimits(p, args.limits)
    // A restore's is the one in its backup (followUp.ts)
    if (args.disk !== undefined && !followUp && !isAdmin(p)) throw refused('disk: only the admin sets a disk limit')
  }

  /** A restore's follow-up: as large as its backup says, or as the server makes one */
  async function checkJobLimits(args: OpIn<'sandbox.create'>): Promise<void> {
    const deps = await d()
    const want = limitsOfJob(args.restoreJob, clampToHost(deps.defaultLimits(), await deps.hostLimits()))
    if (args.limits?.cpus !== want.cpus || args.limits.memory !== want.memory) throw refused("follow-up: limits: not the restore's")
  }

  /** The web tells later how long it took: its proof may be over by then */
  function createEnded(by: Principal, name: unknown): void {
    if (typeof name !== 'string') return
    try { openCreate(name, by) } catch (err) { console.error(`[create] ${name}: how long it took will not be kept:`, err instanceof Error ? err.message : err) }
  }

  async function checkMounts(args: OpIn<'sandbox.setMounts'>): Promise<void> {
    const { sameMount } = await import('../hostMounts')
    const has = (await d()).mountsNow(args.name)
    // One it has gives nothing new: another can be taken away beside it, also with other roots since
    await checkFolders(args.mounts, m => has.some(sameMount(m)))
  }

  async function checkFolders(mounts: HostMount[], known: (m: HostMount) => boolean): Promise<void> {
    const { cleanPath, underRoot } = await import('../hostMounts')
    const roots = (await d()).mountRoots()
    for (const [i, m] of mounts.entries()) {
      if (known(m)) continue
      // As text: the executor has none of the host's folders. Docker says whether it is there
      if (cleanPath(m.host) !== m.host || !underRoot(m.host, roots)) throw refused(`mounts[${i}].host: not a folder that may be mounted`)
      if (cleanPath(m.target) !== m.target) throw refused(`mounts[${i}].target: not a path that may be used`)
    }
  }

  /** Throws unless the caller may do it; what it was given is checked to be of its shape first. Who it is done as: the caller, or whoever a follow-up is for */
  async function allow<K extends OpName>(caller: Caller, op: K, args: OpIn<K>): Promise<Caller> {
    const shape = OP_SCHEMAS[op](args, 'args')
    if (!shape.ok) throw new ExecutorError(400, shape.rule)
    if (isSystem(caller)) {
      if (!SYSTEM_OPS[caller.task]?.includes(op)) throw refused(`system: ${caller.task} may not ${op}`)
      const rule = systemRule(caller.task, op, args)
      if (rule) throw refused(`system: ${caller.task} may not ${op}: ${rule}`)
      const secret = adminsFact(op, args)
      if (secret) throw refused(`system: ${caller.task} may not host.info: ${secret} is the admin's only`)
      if (caller.task !== 'follow-up') {
        await notNobodys(op, args as Record<string, unknown>)
        return caller
      }
    }
    const p = isSystem(caller) ? followUpCaller(op, args) : caller
    // What the whole server does now, and its ready sandboxes, are the admin's to see: no other user's, no system task's
    const secret = adminsFact(op, args)
    if (secret && !isAdmin(p)) throw refused(`the admin's only: host.info ${secret}`)
    if (isSystem(caller) && op === 'sandbox.create') await checkJobLimits(args as OpIn<'sandbox.create'>)
    const a = args as Record<string, unknown>
    switch (ACCESS[op]) {
      case 'system': throw refused(`only Purgatorium itself: ${op}`)
      case 'admin':
        if (!isAdmin(p)) throw refused(`the admin's only: ${op}`)
        if (typeof a.name === 'string') await reach(p, a.name)
        break
      case 'named': await reach(p, a.name as string); break
      case 'names': for (const n of a.names as string[]) await reach(p, n); break
      case 'list': break
      case 'create': await checkCreate(p, args as OpIn<'sandbox.create'>, isSystem(caller)); break
      case 'open': break
    }
    if (SESSION_ONLY.has(op) && p.via !== 'session') throw refused(`only from a browser session: ${op}`)
    if (SCRIPT_ONLY.has(op) && p.via !== 'admin-token') throw refused(`only for the admin's scripts: ${op}`)
    if (op === 'sandbox.setLimits') await withinLimits(p, (args as OpIn<'sandbox.setLimits'>).limits)
    if (op === 'sandbox.setMounts') await checkMounts(args as OpIn<'sandbox.setMounts'>)
    return p
  }

  /** A list has only what the caller reaches */
  async function only<T extends { name: string; owner?: string }>(p: Principal, list: T[]): Promise<T[]> {
    const deps = await d()
    return list.filter(s => { const owner = s.owner ?? deps.ownerOf(s.name); return owner !== null && canAccess(p, owner, s.name) })
  }

  async function streamTarget(caller: Caller, name: string, doing: 'open a shell' | 'reach files' | 'read logs'): Promise<void> {
    if (typeof name !== 'string' || !SANDBOX_NAME.test(name) || COMPANION.test(name)) throw notFound(String(name).slice(0, 80))
    // Only a person: no system task has a way into a sandbox
    if (isSystem(caller)) throw refused(`system: ${caller.task} may not ${doing}`)
    await reach(caller, name)
    // A token, which an agent has, opens no terminal
    if (doing === 'open a shell' && caller.via !== 'session') throw refused(`only from a browser session: ${doing}`)
  }

  return {
    async call(caller, op, args, opts) {
      const by = await allow(caller, op, args)
      const answer = await inner.call(by, op, args, opts)
      if (op === 'sandbox.create' && !isSystem(by)) createEnded(by, (answer as { name?: unknown } | null)?.name)
      if (op === 'sandboxes.list' && !isSystem(by)) return only(by, answer as Array<{ name: string; owner?: string }>) as never
      return answer
    },
    async shell(caller, name, size) {
      await streamTarget(caller, name, 'open a shell')
      return inner.shell(caller, name, size)
    },
    async innerShell(caller, name, o) {
      await streamTarget(caller, name, 'open a shell')
      return inner.innerShell(caller, name, o)
    },
    async download(caller, name, path) {
      await streamTarget(caller, name, 'reach files')
      return inner.download(caller, name, path)
    },
    async upload(caller, name, path, data) {
      await streamTarget(caller, name, 'reach files')
      return inner.upload(caller, name, path, data)
    },
    async logs(caller, name, o, signal) {
      await streamTarget(caller, name, 'read logs')
      return inner.logs(caller, name, o, signal)
    },
  }
}
