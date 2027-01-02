import type { AuditEvent, EventInput } from '../audit/event'
import type { RestoreWay } from '../backup/requests'
import type { Schedule } from '../backup/schedule'
import type { BackupPage, backupOverview, backupView, BackupBrief } from '../backup/view'
import type { ClaudeLogin } from '../claudeLogin'
import type { CopyConsent, CopyRecord } from '../copyConsent'
import type { DeclaredPort } from '../declaredPorts'
import type { DiskInfo } from '../diskUsage'
import type { Target } from '../egress/addresses'
import type { DroppedLine } from '../egress/dropped'
import type { EgressStatus } from '../egress/gateways'
import type { HostMount } from '../hostMounts'
import type { Lock } from '../lock'
import type { ContainerRow, LogEvent, Shown, VolumeRow } from '../innerTypes'
import type { InUse } from '../inner/session'
import type { Limits } from '../resources'
import type { FileEntry } from '../sandboxFiles'
import type { Prune } from '../sleepPrune'
import type { SleepSettings } from '../sleepSettings'
import type { InnerContainer } from '../tcpNames'
import type { Usage } from '../usageSampler'
import type { DrainAnswer } from './events'
import type { Cursor } from './journal'
import type { TerminalResume } from '../terminalResume'
import type { ArchivedSandbox, Busy, Caller, CreatedSandbox, DeletedArchive, DockerStats, Download, HostInfo, RegistryAccess, Removed, RemovedName, SandboxMeta, SandboxState, ShellHandle, StartAnswer, StorageByOwner, WakeAnswer } from './types'

type None = Record<string, never>
export type RestoreJobPhase = 'preparing' | 'prepared' | 'created' | 'committed' | 'done' | 'failed'
/** making: a create of its name is under way (the web's own, whose answer may have been lost): ask again once it is not */
export interface RestoreJobView { phase: RestoreJobPhase; name: string; settings?: Record<string, unknown>; message?: string; making?: boolean }
type Named = { name: string }

export interface CreateArgs {
  /** None: the executor picks one, as for a sandbox nobody named */
  rawName?: string
  innerStack: boolean
  /** The create does not wait for that stack (starterStack.ts) */
  stackInBackground?: boolean
  idleTimeout?: string
  deepSleepAfter?: string
  owner: string
  template?: string
  runtime?: string
  /** Keys for this sandbox only */
  sshKeys?: string[]
  /** The owner's own, as the login service signed them for this owner (sshKeys.signed): the web cannot put in another */
  ownerKeys: string
  limits?: Limits
  /** Its disk limit in bytes, when it is not the server's: the admin's, or its backup's */
  disk?: number
  /** A restore as new's job: the sandbox is held for it from its first moment, before any route exists */
  restoreJob?: string
  /** Host folders in it from its start, the admin's only */
  mounts?: HostMount[]
}

/** One change of a sandbox's outgoing rules, a browser session's; each body is checked where it is carried out. expire: Purgatorium's own, what ran out goes */
export type EgressChange =
  | { allow: Record<string, unknown> }
  | { remove: Record<string, unknown> }
  | { mode: Record<string, unknown> }
  | { gateway: Record<string, unknown> }
  | { expire: true }

/** A change of the addresses ping may go to, in a sandbox's gateway (services/egress/image.ts makes the command) */
export type PingSet =
  | { replace: Array<{ ip: string; timeoutS?: number }> }
  | { add: Array<{ ip: string; timeoutS?: number }> }
  | { delete: string[] }
  | { flush: true }

/** The server's own ranges and the admin's limits, which the web works out (it has the networks and the settings); closed: they cannot be read */
export interface ServerRanges { never: string[]; hostRanges: string[]; closed: boolean; newMode: 'block' | 'monitor'; ownersMayMonitor: boolean }

/** What the web knows of the backup settings: that they are on, and how long a deleted sandbox's are kept. Not where the storage is */
export interface PublicBackupConfig { keepDeletedMs: number }

/** Where the audit drain is: the executor's start, and the last event read of it */
export interface AuditCursor { boot: string; seq: number }

/** Everything the executor does, by name: what it is given and what it answers. */
export interface ExecutorOps {
  // The host
  /** want: only these facts (some take a throw-away container), else all; runtime: the one runtimeMissing is about, else the default */
  'host.info': { in: { want?: Array<keyof HostInfo>; runtime?: string }; out: Partial<HostInfo> }
  'host.webNetworks': { in: None; out: { networks: Record<string, string> } | { noContainer: true } }

  // Sandboxes, read
  /** name: only that one (none when there is no such sandbox) */
  'sandboxes.list': { in: { name?: string }; out: Array<SandboxMeta & { busy?: Busy }> }
  /** The owner of every archived (deleted) sandbox */
  'archive.owners': { in: None; out: string[] }
  /** What each owner's sandboxes, images and archives take (ownerStorage.ts); null: being counted, ask again in a moment */
  'storage.owners': { in: None; out: StorageByOwner | null }
  /** The archives of the caller's deleted sandboxes; the admin's: everyone's */
  'archive.list': { in: None; out: ArchivedSandbox[] }
  /**
   * One for good. typed: the sandbox's name, as the caller typed it; images, backups: these too. No token. An error with
   * imagesGone: the images went, the archive did not
   */
  'archive.delete': { in: { id: string; typed: string; images?: true; backups?: true }; out: DeletedArchive }
  /** listed: for a list's rows, as the last list showed it: inspected again only when its status changed since */
  'sandbox.state': { in: Named & { listed?: boolean }; out: (SandboxState & { busy?: Busy }) | null }
  /** Also for one without containers (being created, waking from deep sleep), which has no state */
  'sandbox.busy': { in: Named; out: Busy | null }
  'sandbox.stats': { in: Named; out: DockerStats }
  'sandbox.usage': { in: { names: string[] }; out: Record<string, Usage | null> }
  'sandbox.disk': { in: { names: string[] }; out: Record<string, DiskInfo> }
  'sandbox.lastPrune': { in: Named; out: Prune }
  /** What it showed when it last ran (its apps and their levels, TCP ports, Hub list), into <what>.json in its folder */
  'sandbox.remember': { in: Named & { what: 'apps' | 'access' | 'allow' | 'tcp' | 'hub'; value: unknown }; out: null }

  // Sandboxes, their life
  /** Answers once it runs. sleep: one to put to sleep first; unlessUnderWay: nothing while another start is under way */
  'sandbox.start': { in: Named & { sleep?: string; unlessUnderWay?: boolean }; out: StartAnswer }
  /** A visit's: answers at once, its start runs on */
  'sandbox.wake': { in: Named; out: WakeAnswer }
  /** How the start of the last 'started' wake ended, once it has */
  'sandbox.wakeEnded': { in: Named; out: { ok: boolean; ms?: number } }
  'sandbox.stop': { in: Named; out: void }
  'sandbox.restart': { in: Named; out: StartAnswer }
  'sandbox.resume': { in: Named; out: void }
  /** ifDue: the scheduler's, nothing unless its time has come (or its network is gone) */
  'sandbox.deepSleep': { in: Named & { ifDue?: boolean }; out: void }
  'sandbox.create': { in: CreateArgs; out: CreatedSandbox }
  /** Its create is over. ms: how long it took until its addresses answered; incarnation: of the one that create made (its answer's run) */
  'sandbox.created': { in: Named & { ms: number; incarnation: string }; out: void }
  /** archive: its data and config are saved first; false only for one made a moment ago for a restore that failed */
  'sandbox.remove': { in: Named & { archive: boolean }; out: Removed }

  /** Puts all that run to sleep, for a stop of the whole server; its next start wakes them. failed: those it could not */
  'sandboxes.pause': { in: None; out: { paused: string[]; failed: string[] } }
  /** Wakes them, once the executor's start is through; it does so itself then, and a sandbox that runs already is in neither list */
  'sandboxes.resume': { in: None; out: { started: string[]; failed: string[] } }

  // What the web's timers ask for
  /** A locked one that sleeps: marked asleep, and its containers go, unless something is under way. enforced: it ran although it was marked */
  'timers.enforceLock': { in: Named; out: { enforced: boolean } }
  /** Starts its frps, socat and egress gateway when they have been stopped for long; which of them were */
  'timers.restartCompanions': { in: Named; out: { stopped: string[] } }
  /** It started again: what the cleaning of its last stop freed is counted */
  'timers.keepPrune': { in: Named; out: void }

  // Settings
  /** Only those given change; all of them after it */
  'sandbox.setLimits': { in: Named & { limits: Partial<Limits> }; out: Limits }
  /** renew: its running session still has the old time */
  'sandbox.setSleep': { in: Named & { changes: Partial<SleepSettings> }; out: { settings: SleepSettings; renew: boolean } }
  'sandbox.setDiskLimit': { in: Named & { bytes: number }; out: void }
  /** Exactly these from now on */
  'sandbox.setMounts': { in: Named & { mounts: HostMount[] }; out: HostMount[] }

  // Keys and access files. ownerKeys: the sandbox's owner's, signed (as in CreateArgs)
  /** onlyRemove: what is no key of theirs goes, none is added. removed: how many went */
  'sandbox.setAuthorizedKeys': { in: Named & { ownerKeys: string; onlyRemove?: boolean }; out: { count: number; removed?: number } }
  'sandbox.addExtraKey': { in: Named & { key: string; ownerKeys: string }; out: { added: boolean } | { error: string } }
  'sandbox.createGeneratedKey': { in: Named; out: { privateKey: string } }
  /** null: it has none. The web cannot read the file */
  'sandbox.generatedKey': { in: Named; out: { privateKey: string } | null }
  /** liveTokens: those that reach it now; the key of any other goes. removed: how many went, without add and move */
  'claudeCode.keys': {
    in: Named & { add?: { tokenId: string; key: string }; move?: { from: string; to: string }; liveTokens: string[] }
    out: { added?: boolean; count: number; removed?: number } | { error: string }
  }
  /** restart: what it answers; without it they load at its next start */
  'dockerKeys.rotate': { in: Named & { restart: boolean }; out: StartAnswer | null }
  /** For p9m-gateway, by a client certificate: pass is p9m-login's word on it (login/seal.ts, DockerPass). Sealed to the
   * gateway's key, so not for the web. null: that certificate does not open this sandbox */
  'dockerKeys.forGateway': { in: Named & { pass: string }; out: { sealed: string } | null }
  /** grant: false takes it back; only from a browser session, whose sub is who gave it */
  'copyConsent.set': { in: Named & { grant: boolean }; out: CopyConsent | null }
  /** reason: why it is copied without the owner's permission. via: what allows it; null when it needs the permission and has none: nothing is recorded then */
  'copyConsent.take': { in: Named & { reason?: string; what?: string }; out: { via: CopyRecord['via'] | null } }
  'claudeLogin.forget': { in: Named; out: ClaudeLogin | null }
  'claudeLogin.refresh': { in: Named; out: void }

  // The title, app names, declared ports, the lock
  /** title: '' for none. onlyIfNone: one that is there stays. Gives the title it has then */
  'sandbox.setTitle': { in: Named & { title: string; onlyIfNone?: boolean }; out: { title: string } }
  'sandbox.setAppNames': { in: Named & { grants: string[] }; out: void }
  /** ports: none to leave them as they are saved; reload: the running machine reads them again, and whether it did */
  'sandbox.setPorts': { in: Named & { ports?: DeclaredPort[]; reload: boolean }; out: { applied: boolean } }
  /** Both only from a browser session: by whom, and as what, is the caller */
  'sandbox.lock': { in: Named; out: Lock }
  'sandbox.unlock': { in: Named; out: void }

  // Inside the sandbox
  'files.list': { in: Named & { path: string }; out: FileEntry[] }
  'files.readText': { in: Named & { path: string }; out: { text: string } }
  'files.mkdir': { in: Named & { path: string }; out: void }
  'files.remove': { in: Named & { path: string }; out: void }
  /** It runs already; its keys are claudeCode.keys'. note: its image could not be pulled, and the container goes on with the one it has */
  'claudeCode.up': { in: Named; out: { note?: string } }

  // The sandbox's own Docker
  /** Its running containers, as its apps are read from them: names, state, ports, p9m's labels and compose's names, nothing else (inner/apps.ts) */
  'inner.apps': { in: Named; out: InnerContainer[] }
  /** For its Containers and Files tabs, a user's only: rows, never Docker's own answer (inner/lists.ts) */
  'inner.containers': { in: Named; out: Shown<ContainerRow> }
  'inner.volumes': { in: Named; out: Shown<VolumeRow> }
  /** Whether somebody has one of its containers open, or something works in one's terminal, though no request comes (inner/session.ts) */
  'inner.inUse': { in: Named; out: InUse }
  /** What its Docker lets in: its CA, and the client certificate with its private key (PEM); '' for one that is not there. Only as the answer to a user's own request */
  'inner.keys': { in: Named; out: { ca_cert: string; client_cert: string; client_key: string } }

  // Outgoing traffic
  /** expired: whose time was over, now gone too (ping entries left out); until: the new entries'; privateClosed: private open ended with it */
  'egress.change': { in: Named & { change: EgressChange }; out: { expired: Target[]; until?: string; privateClosed?: true; warning?: string } }
  'egress.dropped': { in: Named; out: DroppedLine[] | null }
  'egress.ping': { in: Named & { set: PingSet }; out: void }
  /** When its gateway last started; null while it does not run */
  'egress.gatewayStarted': { in: Named; out: string | null }
  'egress.ready': { in: { status: EgressStatus }; out: void }
  'egress.setRanges': { in: ServerRanges; out: void }
  'egress.applyAll': { in: None; out: Array<{ sandbox: string; error: string }> }

  // Backups
  // Who asks is the caller alone. own: on the owners' Backups page (a browser session), where each has only their own,
  // the admin too; else as the API allows it. A refusal is a RefusedError (services/backup/access.ts)
  /** null: backups are off on the server */
  'backup.config': { in: None; out: PublicBackupConfig | null }
  'backup.view': { in: Named; out: ReturnType<typeof backupView> }
  'backup.brief': { in: Named; out: BackupBrief }
  /** The admin's only */
  'backup.overview': { in: None; out: ReturnType<typeof backupOverview> }
  /** The owners' Backups page: what it shows of the caller's sandboxes, restic's messages without where the storage is */
  'backup.page': { in: None; out: BackupPage }
  /** schedule: on, from now on; null: off. The schedule it has then */
  'backup.setSchedule': { in: Named & { schedule: Schedule | null; own?: true }; out: Schedule | null }
  'backup.run': { in: Named & { own?: true }; out: void }
  /** jobId: of a restore as new, which the web goes on with: it makes the sandbox (sandbox.create with restoreJob), then restoreCreated and restoreCommit */
  'backup.restore': { in: { of: { sandbox: string } | { backupId: string }; entryId: string; way: RestoreWay; own?: true }; out: { name: string; jobId?: string } }
  /** Where a restore as new is: settings once prepared (for its create); only its owner's */
  'backup.restoreJob': { in: { jobId: string }; out: RestoreJobView }
  /** The web made the restore's sandbox: it must be the one held for that job */
  'backup.restoreCreated': { in: { jobId: string; name: string; incarnation?: string }; out: void }
  /** Load its data. Asked again: the first answer */
  'backup.restoreCommit': { in: { jobId: string }; out: { phase: RestoreJobPhase } }
  /** The web could not make its sandbox: why */
  'backup.restoreAbandon': { in: { jobId: string; message: string }; out: void }

  // What the web follows up (services/executorEvents.ts): the event worker's only
  /** after: null when it has nothing (its start): a snapshot of what is true now. Waits up to 25 s for an event */
  'events.drain': { in: { after: Cursor | null; max?: number }; out: DrainAnswer }
  /** The web has forgotten a removed sandbox (its sandbox.removed): its name is free. done: false when it was not the name's current removal */
  'sandbox.removalDone': { in: { deletionId: string }; out: { done: boolean } }
  /** Whether that removal is gone and not ACKed yet (the name still held for it): the event worker's only */
  'sandbox.removalPending': { in: { deletionId: string }; out: { pending: boolean } }
  /** The web has stopped the session probes of a held sandbox (its sandbox.holding). counted: false when it was not the hold waited for, or too late */
  'sandbox.quiet': { in: { name: string; holdId: string }; out: { counted: boolean } }

  // The registry
  /**
   * A token for the registry, signed: what of `want` the caller may do. The admin's catalog. password: a sandbox's (its
   * raw name), system task registry only. public: the web's word that these passed their scan, good for a pull
   */
  'registry.token': {
    in: { want: Array<{ repo: string; actions: Array<'pull' | 'push' | 'delete'> }>; catalog?: true; password?: { user: string; password: string }; public?: string[] }
    out: { token: string; access: RegistryAccess; who: 'admin' | 'owner' | 'sandbox' | 'system' } | { refused: 'password' | 'too many' } | ({ refused: 'full'; repo: string } & RegistryUsage) | { refused: 'counting'; repo: string }
  }
  /** What the sandbox has in the registry, of what it may (SANDBOX_REGISTRY) */
  'registry.usage': { in: { name: string }; out: RegistryUsage }
  /** Those of these namespaces that nothing is in any more: the web forgets its scan records of them. No sandboxes' names: a ready one's is as one nobody had */
  'registry.gone': { in: { raws: string[] }; out: { gone: string[] } }

  // The names of removed sandboxes (raw, without the prefix), which stay their owners'
  'names.removed': { in: Record<string, never>; out: RemovedName[] }
  /** The admin frees one. clear: its images go from the registry; forget: it is anybody's. The web forgets its scan records between them */
  'names.clear': { in: { raw: string }; out: void }
  'names.forget': { in: { raw: string }; out: void }

  // The audit log
  /**
   * The executor's audit events after the cursor, as written in its log. gap: some were missed (another start, or older
   * than kept); seqs: each event's place in the executor's journal (a cursor), not the event's own seq in its log
   */
  'audit.drain': { in: { after: AuditCursor }; out: AuditCursor & { events: AuditEvent[]; seqs: number[]; gap?: true } }
  'audit.event': { in: { event: EventInput }; out: void }
}

/** bytes. used: in its images; loose: in none, being uploaded, or deleted or replaced and still on the disk; limit null: none. full: what stops a push */
export interface RegistryUsage { used: number; loose: number; limit: number | null; full: 'images' | 'loose' | null }

export type OpName = keyof ExecutorOps
export type OpIn<K extends OpName> = ExecutorOps[K]['in']
export type OpOut<K extends OpName> = ExecutorOps[K]['out']
export type Handler<K extends OpName> = (caller: Caller, args: OpIn<K>, opts?: { requestId?: string; signal?: AbortSignal }) => Promise<OpOut<K>>

/** The only way from the web to Docker and to writing a sandbox's folder. */
export interface Executor {
  call<K extends OpName>(caller: Caller, op: K, args: OpIn<K>, opts?: { requestId?: string; signal?: AbortSignal }): Promise<OpOut<K>>
  shell(caller: Caller, name: string, size: { cols: number; rows: number }): Promise<ShellHandle>
  /** In one of the containers in its Docker (inner/shell.ts) */
  innerShell(caller: Caller, name: string, o: { container: string; cols: number; rows: number; resume?: TerminalResume }): Promise<ShellHandle>
  download(caller: Caller, name: string, path: string): Promise<Download>
  upload(caller: Caller, name: string, path: string, data: Buffer): Promise<void>
  /**
   * What the containers in its Docker write (inner/logs.ts): the last tail lines of each, or of the one named; with
   * follow then new ones, until signal. Checked when it begins: it may go on for longer than the caller's proof
   */
  logs(caller: Caller, name: string, o: { container?: string; tail: number; follow: boolean }, signal: AbortSignal): Promise<AsyncIterable<LogEvent>>
}
