import { RefusedError } from '../backup/access'
import { BusyError, TooLateError } from '../backup/errors'
import { QuietTimeoutError } from '../backup/quiet'
import { ResticError } from '../backup/restic'
import { EgressError } from '../egress/rules'
import { HeldError } from '../hold'
import { MountError, MOUNTS_MAX } from '../hostMounts'
import { LockedError } from '../lock'
import { NO_DOCKER } from '../noDocker'
import { SANDBOX_NAME } from '../sandboxPaths'
import { NAMES_MAX, PASSWORD_MAX, REPO_MAX, REPO_NAME, REPOS_MAX } from '../naming'
import { ExecutorError } from './errors'
import { InnerError } from '../inner/carry'
import type { OpIn, OpName } from './ops'
import { CleaningUpError } from './removals'
import { PathOutsideError } from '../sandboxFiles'
import { arrayOf, bool, int, jsonData, jsonObject, name, nullable, num, object, oneKeyOf, oneOf, record, str, tagged, type Check } from './schema'
import { KEY, principalCheck, SUB } from './shapes'
import type { Caller, SystemCaller, SystemTask } from './types'

/**
 * What crosses the executor's socket: a system task's name (X-P9m-Principal; a user is who their proof says, proof.ts), what each operation takes (a schema per operation:
 * anything else is refused before it is carried out), and errors that keep their class, code and fields.
 */

// ---- The caller

/** Every system task: a header naming another is refused */
export const SYSTEM_TASKS = ['deep-sleep', 'session-watch', 'lock-watch', 'wake', 'tcp', 'egress', 'access', 'audit', 'backup', 'disk', 'hub', 'quota', 'summary', 'web-start', 'events', 'last-seen', 'follow-up', 'registry', 'ssh-keys'] as const satisfies readonly SystemTask[]
// Each SystemTask is in the list (a task added to types.ts and not here fails to compile)
const allTasks: Record<SystemTask, true> = Object.fromEntries(SYSTEM_TASKS.map(t => [t, true])) as Record<(typeof SYSTEM_TASKS)[number], true>
void allTasks

export { principalCheck }

const systemCallerCheck = object<{ sub: 'system'; role: 'system'; via: 'system'; task: SystemTask }>({
  sub: oneOf('system'), role: oneOf('system'), via: oneOf('system'), task: oneOf(...SYSTEM_TASKS),
})

/** A caller as text, and a system task's header: JSON with every character past ASCII escaped (\uXXXX), which a header cannot hold raw */
export function encodeCaller(c: Caller): string {
  return JSON.stringify(c).replace(/[\u007f-\uffff]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/** The header as the server reads it: a system task, null for anybody else (they need a proof), or the rule it breaks (never its value) */
export function decodeSystem(h: string): SystemCaller | null | { rule: string } {
  let v: unknown
  try { v = JSON.parse(h) } catch { return { rule: 'principal: not JSON' } }
  if ((v as { role?: unknown } | null)?.role !== 'system') return null
  const r = systemCallerCheck(v, 'principal')
  return r.ok ? r.value : { rule: r.rule }
}

// ---- Errors

/** What the routes tell apart by class (instanceof): each crosses the wire as itself */
export const ERROR_CLASSES = {
  HeldError, LockedError, RefusedError, TooLateError, EgressError, MountError, BusyError, ExecutorError,
  CleaningUpError, QuietTimeoutError, ResticError, InnerError,
} as const
type ErrorClassName = keyof typeof ERROR_CLASSES

export interface WireError {
  /** A key of ERROR_CLASSES, or Error */
  name: string
  message: string
  /** The HTTP status the server answers with */
  status: number
  code?: string
  statusCode?: number
  /** The error's other own fields that are plain data (a refusal's url, a quota's refusal, an egress error's extra) */
  fields?: Record<string, unknown>
}

/** An error's own fields worth keeping are small plain data: anything else (a cause, a socket) stays behind */
const FIELDS_MAX_BYTES = 16 * 1024
const NOT_FIELDS = new Set(['name', 'message', 'stack', 'code', 'statusCode', 'cause'])

/** Each field kept while they fit, the smallest first: a big one (an EgressError's extra) never takes a status with it */
function plainFields(err: object): Record<string, unknown> | undefined {
  const sized: Array<[string, unknown, number]> = []
  for (const [k, v] of Object.entries(err)) {
    if (NOT_FIELDS.has(k) || v === undefined || typeof v === 'function') continue
    let json: string | undefined
    try { json = JSON.stringify(v) } catch { continue }
    if (json === undefined) continue
    sized.push([k, v, Buffer.byteLength(json) + Buffer.byteLength(k) + 4])
  }
  const out: Record<string, unknown> = {}
  let used = 2
  for (const [k, v, size] of sized.sort((a, b) => a[2] - b[2])) {
    if (used + size > FIELDS_MAX_BYTES) break
    out[k] = v
    used += size
  }
  return Object.keys(out).length ? out : undefined
}

const classOf = (err: unknown): ErrorClassName | null => {
  for (const [key, cls] of Object.entries(ERROR_CLASSES) as Array<[ErrorClassName, new (...a: never[]) => Error]>) if (err instanceof cls) return key
  return null
}

function statusOf(err: unknown, cls: ErrorClassName | null): number {
  if (err instanceof ExecutorError) return err.status
  if (err instanceof PathOutsideError) return 400
  if (err instanceof InnerError) return err.why === 'no web' || err.why === 'no reader' ? 503 : 502
  if (cls === 'HeldError' || cls === 'LockedError' || cls === 'BusyError' || cls === 'CleaningUpError') return 409
  if (err instanceof Error && err.message.startsWith('Sandbox not found:')) return 404
  if (err instanceof Error && err.message === NO_DOCKER) return 409
  return 500
}

/** What Node and dockerode put on an error of a command, a file or Docker, and `log` (subpathMigration.ts): for the executor's log only */
const KEPT_BACK = ['cmd', 'stdout', 'stderr', 'killed', 'signal', 'spawnargs', 'path', 'dest', 'address', 'syscall', 'errno', 'json', 'reason', 'log'] as const

/**
 * The message of an error that is of none of our classes. Ours are written for who reads them; Node's name the command
 * line and whole paths, Docker's the host's folders. What Docker said stays: a user has to read why a start failed.
 */
function toldMessage(err: Error): string {
  const e = err as Error & Partial<Record<(typeof KEPT_BACK)[number], unknown>>
  let m = err.message
  if (m.startsWith('Command failed')) {
    // A command line can have more than one line: Node gives it in cmd
    const line = typeof e.cmd === 'string' && m.startsWith(`Command failed: ${e.cmd}`) ? `Command failed: ${e.cmd}` : m.split('\n')[0]
    m = (typeof e.stderr === 'string' && e.stderr.trim()) || m.slice(line.length).trim() || "a command failed without a word: see p9m-executor's log"
  }
  if (typeof e.syscall === 'string') for (const p of [e.path, e.dest, e.address]) if (typeof p === 'string' && p.includes('/')) m = m.split(p).join(p.split('/').filter(Boolean).pop() ?? '')
  const own = process.env.HOST_SANDBOXES_DIR?.replace(/\/+$/, '')
  if (own) m = m.split(own).join('opt/sandboxes')
  return m.replace(/[^\s"'`:,=()]+/g, withoutHostFolder)
}

/** /<Docker's folder>/volumes/<volume>/_data/x as "volume <volume>/x", /<install folder>/opt/sandboxes/x as opt/sandboxes/x; any other word as it is */
function withoutHostFolder(word: string): string {
  if (!word.startsWith('/')) return word
  const parts = word.split('/'), data = parts.indexOf('_data')
  if (data > 2 && parts[data - 2] === 'volumes') return `volume ${[parts[data - 1], ...parts.slice(data + 1)].join('/')}`
  const opt = parts.findIndex((p, i) => i > 1 && p === 'opt' && parts[i + 1] === 'sandboxes')
  return opt > 0 ? parts.slice(opt).join('/') : word
}

/** Whether something of it does not cross (toWireError): then the executor's own log has to have it */
export const keepsBack = (err: unknown): boolean =>
  err instanceof Error && classOf(err) === null && (KEPT_BACK.some(k => Object.hasOwn(err, k)) || toldMessage(err) !== err.message)

export function toWireError(err: unknown): WireError {
  if (!(err instanceof Error)) return { name: 'Error', message: String(err), status: 500 }
  const cls = classOf(err)
  const { code, statusCode } = err as { code?: unknown; statusCode?: unknown }
  const fields = plainFields(cls ? err : Object.fromEntries(Object.entries(err).filter(([k]) => !(KEPT_BACK as readonly string[]).includes(k))))
  return {
    name: cls ?? 'Error',
    message: cls ? err.message : toldMessage(err),
    status: statusOf(err, cls),
    ...(typeof code === 'string' ? { code } : {}),
    ...(typeof statusCode === 'number' ? { statusCode } : {}),
    ...(fields ? { fields } : {}),
  }
}

/**
 * The error again, of its class (instanceof holds), with its message, code and fields; its constructor is not run (each
 * takes other arguments, and would make its message again). A name not registered is a plain Error.
 */
export function fromWireError(w: WireError): Error {
  const cls = Object.hasOwn(ERROR_CLASSES, w.name) ? ERROR_CLASSES[w.name as ErrorClassName] : Error
  const err = Object.create(cls.prototype) as Error & Record<string, unknown>
  Object.defineProperty(err, 'message', { value: String(w.message), writable: true, configurable: true, enumerable: false })
  const errName = cls === Error ? 'Error' : w.name
  Object.defineProperty(err, 'name', { value: errName, writable: true, configurable: true, enumerable: false })
  Object.defineProperty(err, 'stack', { value: `${errName}: ${w.message}\n    at (executor)`, writable: true, configurable: true, enumerable: false })
  for (const [k, v] of Object.entries(w.fields ?? {})) if (!NOT_FIELDS.has(k)) err[k] = v
  if (w.code !== undefined) err.code = w.code
  if (w.statusCode !== undefined) err.statusCode = w.statusCode
  return err
}

// ---- What each operation takes

const PATH = str(/^[^\u0000]*$/, 4096)
const ABS_PATH = str(/^\/[^\u0000]*$/, 4096)
const ID = str(/^[A-Za-z0-9._:-]+$/, 100)
const UUIDISH = str(/^[A-Za-z0-9-]+$/, 64)
const TEXT = (max: number) => str(/^[^\u0000]*$/, max)
const LINE = (max: number) => str(undefined, max)
/** An owner's keys as the login service signed them (proof.ts reads them) */
const SIGNED_KEYS = str(/^[\x20-\x7e]+$/, 1024 * 1024)
/** A key someone pasted: its handler checks it and says what is wrong with it (a second line, a private key) */
const PASTED_KEY = TEXT(16 * 1024)
const NAMES = arrayOf(name, 10_000)
const REPO = str(REPO_NAME, REPO_MAX)
const RAW_NAME = str(/^[a-z0-9][a-z0-9_-]{0,62}$/, 63)
const SNAPSHOT_ID = str(/^[0-9a-f]{64}$/, 64)
const SLEEP_VALUE = str(/^[0-9a-z]+$/, 20)
const own = oneOf(true)

const limits = object<{ cpus: number; memory: number }>({ cpus: num(0.01, 4096), memory: int(1, 2 ** 52) })
const someLimits = object<{ cpus?: number; memory?: number }>({ cpus: num(0.01, 4096), memory: int(1, 2 ** 52) }, { optional: ['cpus', 'memory'] })
const sleepChanges = object<{ idle_timeout?: string; deep_sleep_after?: string }>({ idle_timeout: SLEEP_VALUE, deep_sleep_after: SLEEP_VALUE }, { optional: ['idle_timeout', 'deep_sleep_after'] })
const mount = object<{ host: string; target: string; readonly: boolean }>({ host: ABS_PATH, target: ABS_PATH, readonly: bool })
const declaredPort = object<{ port: number; name: string; type: 'http' | 'tcp'; access?: string; allow?: string[] }>({
  port: int(1, 65535), name: LINE(63), type: oneOf('http', 'tcp'), access: oneOf('public', 'certificate', 'domain', 'invited', 'owner'), allow: arrayOf(LINE(320), 1000),
}, { optional: ['access', 'allow'] })
const cursor = object<{ boot: string; seq: number }>({ boot: UUIDISH, seq: int(0, Number.MAX_SAFE_INTEGER) })
const pingEntry = object<{ ip: string; timeoutS?: number }>({ ip: LINE(64), timeoutS: int(0, 31 * 24 * 3600) }, { optional: ['timeoutS'] })
const RULE_BODY = jsonObject(64 * 1024)
const actor = object<Record<string, unknown>>({
  sub: SUB, role: oneOf('user', 'admin'), via: oneOf('session', 'token', 'admin-token', 'user-session', 'one-time', 'registry-password'), token_id: LINE(64), scope: LINE(100),
}, { optional: ['role', 'via', 'token_id', 'scope'] })
const auditTarget = object<Record<string, unknown>>({ kind: LINE(40), name: LINE(320), owner: SUB }, { optional: ['owner'] })
const detailValue: Check<string | number | boolean> = (v, at) =>
  typeof v === 'string' ? (v.length <= 2000 ? { ok: true, value: v } : { ok: false, rule: `${at}: longer than 2000` })
    : typeof v === 'number' && Number.isFinite(v) ? { ok: true, value: v }
      : typeof v === 'boolean' ? { ok: true, value: v } : { ok: false, rule: `${at}: not a string, number or true/false` }
const auditEvent = object<Record<string, unknown>>({
  action: str(/^[a-z][a-z0-9_.-]*$/, 100), outcome: oneOf('ok', 'denied', 'failed'), status: int(100, 599), channel: oneOf('api', 'mcp', 'script', 'system'),
  actor, ip: LINE(64), target: auditTarget, detail: record(/^[a-z][a-z0-9_]*$/, detailValue, 50),
}, { optional: ['status', 'ip', 'target', 'detail'] })

const none = object<Record<string, never>>({})
const named = object<{ name: string }>({ name })
/** Its name and these keys (each given, unless listed in optional) */
const withName = (shape: Record<string, Check<unknown>>, optional: string[] = []) => object<Record<string, unknown>>({ name, ...shape }, { optional })

type Schemas = { [K in OpName]: Check<OpIn<K>> }
const s = (c: Check<unknown>) => c as Check<never>

export const OP_SCHEMAS: Schemas = {
  'host.info': s(object({ want: arrayOf(oneOf('resources', 'runtimes', 'defaultRuntime', 'runtimeMissing', 'os', 'apiVersion', 'diskFree', 'desktopWindows', 'kvm', 'load', 'instant', 'pool', 'openPorts', 'hardDisk'), 20), runtime: LINE(63) }, { optional: ['want', 'runtime'] })),
  'host.webNetworks': s(none),

  'sandboxes.list': s(object({ name }, { optional: ['name'] })),
  'archive.owners': s(none),
  'storage.owners': s(none),
  'archive.list': s(none),
  'archive.delete': s(object({ id: LINE(255), typed: LINE(200), images: own, backups: own }, { optional: ['images', 'backups'] })),
  'sandboxes.pause': s(none),
  'sandboxes.resume': s(none),
  'sandbox.state': s(withName({ listed: bool }, ['listed'])),
  'sandbox.busy': s(named),
  'sandbox.stats': s(named),
  'sandbox.usage': s(object({ names: NAMES })),
  'sandbox.disk': s(object({ names: NAMES })),
  'sandbox.lastPrune': s(named),
  'sandbox.remember': s(withName({ what: oneOf('apps', 'access', 'allow', 'tcp', 'hub'), value: jsonData(256 * 1024) })),

  'sandbox.start': s(withName({ sleep: name, unlessUnderWay: bool }, ['sleep', 'unlessUnderWay'])),
  'sandbox.wake': s(named),
  'sandbox.wakeEnded': s(named),
  'sandbox.stop': s(named),
  'sandbox.restart': s(named),
  'sandbox.resume': s(named),
  'sandbox.deepSleep': s(withName({ ifDue: bool }, ['ifDue'])),
  'sandbox.create': s(object({
    rawName: RAW_NAME, innerStack: bool, stackInBackground: bool, idleTimeout: SLEEP_VALUE, deepSleepAfter: SLEEP_VALUE, owner: SUB, template: LINE(100), runtime: LINE(63),
    sshKeys: arrayOf(KEY, 100), ownerKeys: SIGNED_KEYS, limits, disk: int(1024 ** 3, Number.MAX_SAFE_INTEGER), restoreJob: UUIDISH, mounts: arrayOf(mount, MOUNTS_MAX),
  }, { optional: ['stackInBackground', 'mounts', 'disk', 'rawName', 'idleTimeout', 'deepSleepAfter', 'template', 'runtime', 'sshKeys', 'limits', 'restoreJob'] })),
  'sandbox.created': s(withName({ ms: num(0, 31 * 24 * 3_600_000), incarnation: UUIDISH })),
  'sandbox.remove': s(withName({ archive: bool })),

  'timers.enforceLock': s(named),
  'timers.restartCompanions': s(named),
  'timers.keepPrune': s(named),

  'sandbox.setLimits': s(withName({ limits: someLimits })),
  'sandbox.setSleep': s(withName({ changes: sleepChanges })),
  'sandbox.setDiskLimit': s(withName({ bytes: int(0, Number.MAX_SAFE_INTEGER) })),
  'sandbox.setMounts': s(withName({ mounts: arrayOf(mount, 50) })),

  'sandbox.setAuthorizedKeys': s(withName({ ownerKeys: SIGNED_KEYS, onlyRemove: bool }, ['onlyRemove'])),
  'sandbox.addExtraKey': s(withName({ key: PASTED_KEY, ownerKeys: SIGNED_KEYS })),
  'sandbox.createGeneratedKey': s(named),
  'sandbox.generatedKey': s(named),
  'claudeCode.keys': s(withName({
    add: object({ tokenId: str(/^[A-Za-z0-9_-]+$/, 64), key: PASTED_KEY }),
    move: object({ from: str(/^[A-Za-z0-9_-]+$/, 64), to: str(/^[A-Za-z0-9_-]+$/, 64) }),
    liveTokens: arrayOf(str(/^[A-Za-z0-9_-]+$/, 64), 10_000),
  }, ['add', 'move'])),
  'dockerKeys.rotate': s(withName({ restart: bool })),
  'dockerKeys.forGateway': s(withName({ pass: str(/^[\x20-\x7e]+$/, 4096) })),
  'copyConsent.set': s(withName({ grant: bool })),
  'copyConsent.take': s(withName({ reason: str(/^(?=.*\S)[^\u0000-\u001f\u007f]*$/, 1000), what: LINE(1000) }, ['reason', 'what'])),
  'claudeLogin.forget': s(named),
  'claudeLogin.refresh': s(named),

  'sandbox.setTitle': s(withName({ title: LINE(240), onlyIfNone: bool }, ['onlyIfNone'])),
  'sandbox.setAppNames': s(withName({ grants: arrayOf(LINE(320), 1000) })),
  'sandbox.setPorts': s(withName({ ports: arrayOf(declaredPort, 200), reload: bool }, ['ports'])),
  'sandbox.lock': s(named),
  'sandbox.unlock': s(named),

  'files.list': s(withName({ path: PATH })),
  'files.readText': s(withName({ path: PATH })),
  'files.mkdir': s(withName({ path: PATH })),
  'files.remove': s(withName({ path: PATH })),
  'claudeCode.up': s(named),

  'inner.apps': s(named),
  'inner.containers': s(named),
  'inner.volumes': s(named),
  'inner.inUse': s(named),
  'inner.keys': s(named),

  'egress.change': s(withName({ change: oneKeyOf({ allow: RULE_BODY, remove: RULE_BODY, mode: RULE_BODY, gateway: RULE_BODY, expire: oneOf(true) }) })),
  'egress.dropped': s(named),
  'egress.ping': s(withName({ set: oneKeyOf({ replace: arrayOf(pingEntry, 1000), add: arrayOf(pingEntry, 1000), delete: arrayOf(LINE(64), 1000), flush: oneOf(true) }) })),
  'egress.gatewayStarted': s(named),
  'egress.ready': s(object({ status: oneOf('off', 'pending', 'active') })),
  'egress.setRanges': s(object({
    never: arrayOf(LINE(64), 10_000), hostRanges: arrayOf(LINE(64), 10_000), closed: bool, newMode: oneOf('block', 'monitor'), ownersMayMonitor: bool,
  })),
  'egress.applyAll': s(none),

  'backup.config': s(none),
  'backup.view': s(named),
  'backup.brief': s(named),
  'backup.overview': s(none),
  'backup.page': s(none),
  'backup.setSchedule': s(withName({ schedule: nullable(object({ cron: LINE(100), timeZone: LINE(64) })), own }, ['own'])),
  'backup.run': s(withName({ own }, ['own'])),
  'backup.restore': s(object({
    of: oneKeyOf({ sandbox: name, backupId: UUIDISH }),
    entryId: SNAPSHOT_ID,
    way: tagged('how', {
      restore_in_place: object({ how: oneOf('restore_in_place'), typed: nullable(LINE(200)) }),
      restore_as_new: object({ how: oneOf('restore_as_new'), underOldName: oneOf(true) }, { optional: ['underOldName'] }),
    }),
    own,
  }, { optional: ['own'] })),
  'backup.restoreJob': s(object({ jobId: UUIDISH })),
  'backup.restoreCreated': s(object({ jobId: UUIDISH, name, incarnation: UUIDISH }, { optional: ['incarnation'] })),
  'backup.restoreCommit': s(object({ jobId: UUIDISH })),
  'backup.restoreAbandon': s(object({ jobId: UUIDISH, message: TEXT(2000) })),

  'registry.token': s(object({
    want: arrayOf(object({ repo: REPO, actions: arrayOf(oneOf('pull', 'push', 'delete'), 3) }), REPOS_MAX), catalog: oneOf(true),
    password: object({ user: RAW_NAME, password: LINE(PASSWORD_MAX) }), public: arrayOf(REPO, REPOS_MAX),
  }, { optional: ['catalog', 'password', 'public'] })),

  'registry.usage': s(object({ name })),
  'registry.gone': s(object({ raws: arrayOf(RAW_NAME, NAMES_MAX) })),

  'names.removed': s(object({})),
  'names.clear': s(object({ raw: RAW_NAME })),
  'names.forget': s(object({ raw: RAW_NAME })),

  'events.drain': s(object({ after: nullable(cursor), max: int(1, 500) }, { optional: ['max'] })),
  'sandbox.removalDone': s(object({ deletionId: ID })),
  'sandbox.removalPending': s(object({ deletionId: ID })),
  'sandbox.quiet': s(object({ name, holdId: LINE(64) })),

  'audit.drain': s(object({ after: cursor })),
  'audit.event': s(object({ event: auditEvent })),
}

/** For tests and the server: the sandbox name pattern the schemas use */
export { SANDBOX_NAME }
