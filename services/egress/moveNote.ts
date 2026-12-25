import fs from 'fs'
import path from 'path'
import type { ProjectContainer } from '../docker'
import { copyMounts } from '../hostMounts'
import { readSandboxFileIfAny, writeSandboxFileAtomic } from '../sandboxFs'
import { MOVE_FILE } from './state'

/** What is noted in a sandbox's directory (egress-move.json) while its containers are made anew (migration.ts, renew.ts) */

export type Was = 'running' | 'stopped' | 'none'
/**
 * What it was before: compose file, daemon.json and egress.json as they were (null: none). renew: only these services
 * are still to be made from the file it has now, one after another; the sandbox itself is not touched and nothing is put
 * back.
 */
export interface Note { was: Was; compose: string; daemon: string | null; egress: string | null; renew?: string[] }

export const RUNNING = new Set(['running', 'restarting', 'paused'])
/** What its project was, from every container of it: none (deep sleep), running (one runs, or its own last start failed), stopped.
 * Not the error of one beside it: Docker tries those of a sandbox put to sleep too, when it starts itself */
export function wasOf(list: ProjectContainer[]): Was {
  if (!list.length) return 'none'
  return list.some(c => RUNNING.has(c.state) || (c.service === 'sandbox' && c.error)) ? 'running' : 'stopped'
}

/**
 * The note's compose file with the host mounts the sandbox has now: one the admin took away (or added) since the note was
 * made stays so when the file is put back.
 */
const withMountsOfNow = (dir: string, compose: string): string => copyMounts(compose, fs.readFileSync(path.join(dir, 'docker-compose.yml'), 'utf8'))

/** null: no note; throws for one that cannot be read (nothing tells what the sandbox was: it is left alone) */
export function readNote(dir: string): Note | null {
  if (!fs.existsSync(path.join(dir, MOVE_FILE))) return null
  const n = JSON.parse(readSandboxFileIfAny(dir, MOVE_FILE, 4 * 1024 * 1024) ?? 'null') as Partial<Note> | null
  const text = (v: unknown) => v === null || typeof v === 'string'
  const names = (v: unknown) => v === undefined || (Array.isArray(v) && v.every(s => typeof s === 'string'))
  if (!n || !['running', 'stopped', 'none'].includes(n.was as string) || typeof n.compose !== 'string' || !text(n.daemon) || !text(n.egress) || !names(n.renew)) {
    throw new Error(`its ${MOVE_FILE} cannot be read`)
  }
  return { ...n as Note, compose: withMountsOfNow(dir, n.compose) }
}
export const writeNote = (dir: string, note: Note): void => writeSandboxFileAtomic(dir, MOVE_FILE, JSON.stringify(note), 0o600)
export const removeNote = (dir: string): void => fs.rmSync(path.join(dir, MOVE_FILE), { force: true })
