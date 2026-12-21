// The Files tab: browse, upload and download a sandbox's own files, in the folders that outlive a deep sleep
// (they are volumes; anything else in the sandbox container is gone when it is recreated), and the volumes of the
// apps in its own Docker, whose files are in the sandbox container too (docker_data, at /var/lib/docker).
import path from 'node:path'
import { parseMemory } from './resources'
import { hasDocker } from './capabilities'

export const FILE_ROOTS = ['/root', '/home', '/srv', '/opt']
/** A VM sandbox (no Docker) keeps its whole disk: its /etc is shown too; it has no inner Docker volumes. */
export const VM_FILE_ROOTS = [...FILE_ROOTS, '/etc']
/** The folders a sandbox's Files tab shows: a VM's /etc too. */
export const fileRootsOf = (name: string): string[] => hasDocker(name) ? FILE_ROOTS : VM_FILE_ROOTS
const rootsText = (roots: string[]) => `${roots.slice(0, -1).join(', ')} and ${roots.at(-1)}`

export const VOLUMES_DIR = '/var/lib/docker/volumes'
// A volume's files, as the sandbox's dockerd keeps them (its volume names: Docker's own rule)
const IN_VOLUME = /^\/var\/lib\/docker\/volumes\/([a-zA-Z0-9][a-zA-Z0-9_.-]*)\/_data(?:\/|$)/

/** The inner Docker volume a (normalized) path is in, with the folder that holds its files; null outside them. */
export function volumeOf(p: string): { name: string; root: string } | null {
  const m = IN_VOLUME.exec(p)
  return m ? { name: m[1], root: `${VOLUMES_DIR}/${m[1]}/_data` } : null
}

/** A path outside what is kept and shown: the caller's mistake (400 over the executor's socket, wire.ts) */
export class PathOutsideError extends Error { override name = 'PathOutsideError' }

/** A normalized absolute path inside one of the roots or (a Docker sandbox's) an inner Docker volume, or an error. */
export function safePath(p: string, roots: string[] = FILE_ROOTS): string {
  const n = p.startsWith('/') ? path.posix.normalize(p).replace(/(.)\/+$/, '$1') : ''
  const vm = roots.includes('/etc')
  if (!roots.some(r => n === r || n.startsWith(`${r}/`)) && (vm || !volumeOf(n))) {
    throw new PathOutsideError(vm ? `Only ${rootsText(roots)} are kept (and shown): ${p || '(no path)'}` : `Only ${rootsText(roots)} are kept (and shown), and the apps' volumes: ${p || '(no path)'}`)
  }
  return n
}

export interface FileEntry { name: string; type: 'dir' | 'file' | 'link' | 'other'; size: number; mtime: string }

const DEFAULT_MAX_UPLOAD = '100m'

/** FILES_MAX_UPLOAD: the largest file the Files tab takes (e.g. 100m, 1g); invalid → the default. */
export function filesMaxUpload(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.FILES_MAX_UPLOAD
  const v = raw ? parseMemory(raw) : null
  if (raw && v === null) console.warn(`[files] invalid FILES_MAX_UPLOAD "${raw}", using ${DEFAULT_MAX_UPLOAD}`)
  return v ?? parseMemory(DEFAULT_MAX_UPLOAD)!
}
