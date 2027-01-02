import type { Duplex } from 'node:stream'
import type { Principal } from '../principal'
import type { Limits } from '../resources'
import type { Hold } from '../hold'
import type { WakeRefusal } from '../quota'
import type { Run } from './runs'

/**
 * The types that pass between the web and the executor. Types only: both sides import this file, and neither gets any
 * of the other's code by it.
 */

/** What Purgatorium does by itself, not for a signed-in user */
export type SystemTask = 'deep-sleep' | 'session-watch' | 'lock-watch' | 'wake' | 'tcp' | 'egress' | 'access' | 'audit' | 'backup' | 'disk' | 'hub' | 'quota' | 'summary' | 'web-start' | 'events' | 'last-seen' | 'follow-up' | 'registry' | 'ssh-keys'
export interface SystemCaller { sub: 'system'; role: 'system'; via: 'system'; task: SystemTask }
/** Who an operation is done for */
export type Caller = Principal | SystemCaller

/** What a registry token lets do, as the registry reads it */
export type RegistryAccess = Array<{ type: 'repository' | 'registry'; name: string; actions: string[] }>

/** A name that is somebody's and no sandbox has now, without the prefix. owner null: not known whose. images: something was pushed to it; images_until: when these go by themselves (REGISTRY_KEEP_DELETED) */
export interface RemovedName { name: string; owner: string | null; removed_at?: string; images: boolean; images_until?: string }

/**
 * An archived (deleted) sandbox. id: its folder's name; size: in bytes, null when it cannot be told; leftover: what was
 * left of a half-deleted one, without its settings; images: some are left under its name, until images_until (none: for ever); backups: how many are kept
 */
export interface ArchivedSandbox { id: string; name: string; owner: string; archived_at: string; size: number | null; title?: string; template?: string; runtime?: string; parts?: true; leftover?: true; images: boolean; images_until?: string; backups: number; deletes_at?: string }
/**
 * What an owner has, in bytes. images: of the sandboxes they have; removed_images: of those they had, until
 * removed_images_until, when the last of them go (missing: some do not go by themselves)
 */
export interface OwnerStorage { used: number; sandboxes: number; images: number; removed_images: number; removed_images_until?: string; archives: number }
/** at: when it was counted; limit: what a user may have in all (USER_DISK), null for no limit; owners: those who have something */
export interface StorageByOwner { at: string; limit: number | null; owners: Record<string, OwnerStorage> }

/** What was deleted for good */
export interface DeletedArchive { name: string; owner: string; size: number | null; images: boolean; backups: number }

/** What is being done with a sandbox just now */
export interface Busy {
  creating?: true
  /** Where it wakes from, once that is known */
  starting?: true | 'asleep' | 'deep_sleep'
  removing?: true
  startUnderWay?: true
  /** Asleep since the whole server is being stopped: its next start wakes it, nothing else does by itself */
  paused?: true
  /** Its starter stack is still on its way, or failed (starterStack.ts) */
  stack?: { since: number; error?: string }
  job?: 'backup' | 'restore'
  asked?: 'backup' | 'restore'
  /** Its last start (ms): not cleared, so this alone does not mean that anything is under way */
  wokenAt?: number
}

/** What a start did; ms: from the start of its containers until they run. running: it ran already */
export type StartAnswer = { result: 'started'; from: 'asleep' | 'deep_sleep'; ms: number } | { result: 'running' } | { result: 'under_way' }

/** What a visit to a sandbox's address found, or began */
export interface WakeAnswer {
  result: 'not_found' | 'started' | 'in_progress' | 'running' | 'limit' | 'held' | 'locked' | 'refused' | 'no_image'
  from?: 'asleep' | 'deep_sleep'
  refusal?: WakeRefusal
  reason?: Hold['reason']
  failed?: true
  /** running: its last start (ms) */
  wokenAt?: number
}

export interface CreateSandboxResult {
  name: string
  docker_host: string
  ca_cert: string
  client_cert: string
  client_key: string
  tunnel_urls: string[]
  /** Its Docker was not waited for: it takes connections within seconds. Absent once it runs, or for a VM without Docker */
  docker_starting?: true
  registry_url: string
  registry_username: string
  registry_password: string
  extras: Record<string, string>
  /** The sandbox's generated SSH private key (SSH runtimes only); also GET /sandboxes/:name/ssh-key */
  ssh_private_key?: string
}

/** Made and started; its addresses are the web's to wait for. expected: its apps' hosts; tunnel: they come through frps */
export type CreatedSandbox = Omit<CreateSandboxResult, 'tunnel_urls'> & { expected: string[]; tunnel: boolean; run: Run }

/** archiveDir: empty when nothing was archived. An error after the archive was written has archived: true */
export interface Removed { archiveDir: string; archived: boolean }

export interface HostInfo {
  resources: Limits
  runtimes: string[]
  defaultRuntime: string
  runtimeMissing: string | null
  os: { OperatingSystem?: string; KernelVersion?: string; Architecture?: string }
  apiVersion: string
  diskFree: number | null
  desktopWindows: boolean
  kvm: string | null
  /** The admin's only. What the whole server uses now, from the executor's last two samples; null: not two yet, or /proc cannot be read */
  load: { cpu: number; memory: number } | null
  /** Whether a create of this caller's may be given a ready sandbox (SANDBOX_POOL): of the default runtime, without settings of its own */
  instant: boolean
  /** The admin's only: the ready sandboxes (pool/keep.ts). memory: what they use, as last sampled; null: not sampled yet */
  pool: { wanted: number; ready: number; filling: boolean; why?: string; memory: number | null; stuck: Array<{ name: string; failures: number; error: string }> }
  /** The admin's only: Purgatorium's own ports that other machines reach past Traefik's entrances for them, as `<address>:<port> (<service>)`; the strict mode needs none */
  openPorts: string[]
  /** The admin's only: whether the kernel holds sandboxes to their disk limits here; why: if not, why not. null: not known now */
  hardDisk: { hard: boolean; why: string | null } | null
}

/** A container of a compose project: its service, its state (running, exited, created...) and why its start failed. */
export interface ProjectContainer { service: string; state: string; error: string; mounts?: { Type?: string; Name?: string; Source?: string; Destination: string }[]; /** Docker's text; not in a list of all projects */ finishedAt?: string }

export interface SandboxMeta {
  name: string
  template: string
  /** p9m.runtime label; "" for sandboxes created before runtimes existed */
  runtime: string
  /** p9m.compose label: "edited" when created from a changed or pasted compose text */
  compose: 'template' | 'edited'
  /** p9m.ssh label: created with an sshd (root, key only) */
  ssh: boolean
  owner: string
  status: string
  container_id: string
  created_at: string
  /** Set when the container is not running because its last start failed (Docker's State.Error) */
  start_error?: string
  /** Set when it could not be made anew for this version: why, and what to do. Its old containers may run on */
  not_moved?: string
  /** From the p9m.docker / p9m.apps stamp: whether it runs an inner Docker, and where its apps come from */
  docker?: boolean
  app_source?: 'labels' | 'declared'
}

export interface SandboxState {
  name: string
  status: string
  finishedAt: string
  deepSleepAfter: string | undefined
  /** Attached to a network that no longer exists (e.g. traefik-net re-created): it cannot start again. */
  staleNetwork: boolean
  /** Why the last start failed (Docker's State.Error), empty if it did not */
  error: string
  /** When the container last started (Docker's State.StartedAt) */
  startedAt?: string
  /** When the container was created (Docker's Created): for one recreated while asleep and never started */
  createdAt?: string
  /** Of such a one: since when the sandbox sleeps, where that was noted as it was recreated (services/lastRunning.ts) */
  asleepSince?: string
}

export type DockerStats = {
  cpu_stats: { cpu_usage: { total_usage: number }; system_cpu_usage?: number; online_cpus?: number }
  precpu_stats: { cpu_usage: { total_usage: number }; system_cpu_usage?: number }
  memory_stats: { usage?: number; limit?: number; stats?: Record<string, number> }
}

/** A shell with a TTY in a sandbox */
export interface ShellHandle {
  stream: Duplex
  resize(cols: number, rows: number): Promise<void>
  exitCode(): Promise<number | null>
  kill(): Promise<void>
}

/** A file, or a folder as a tar */
export interface Download { kind: 'file' | 'dir'; size: number | null; body: AsyncIterable<Uint8Array> }
