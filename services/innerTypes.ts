/** What a sandbox's own Docker has, as the executor gives it (executor/inner/lists.ts) and the web shows it */

/** more: there is more than can be shown */
export interface Shown<T> { rows: T[]; more?: true }

/** project, service: compose's, null for a container made otherwise */
export interface ContainerRow { name: string; project: string | null; service: string | null; image: string; state: string; status: string }

/** A container that mounts a volume, and where */
export interface VolumeUser { name: string; service: string | null; running: boolean; mount: string }
/** path: its files' folder in the sandbox */
export interface VolumeRow { name: string; path: string; project: string | null; containers: VolumeUser[] }

/**
 * What the containers in a sandbox write (inner.logs): a line, or something about them. container: its compose service,
 * else its name. note with a container: that one stopped; with a status: how the whole goes, stopped and error being its end
 */
export type LogEvent =
  | { container: string; stream: 'out' | 'err'; line: string; t: string }
  | { note: string; status?: 'following' | 'stopped' | 'error' | 'empty'; container?: string }
