import { randomUUID } from 'crypto'
import fs from 'fs'
import path from 'path'
import { sandboxDir } from '../sandboxPaths'

/** One sandbox of a name (its incarnation: a new one for each create) in one of its runs (a start of its containers) */
export interface Run { incarnation: string; revision: string }

const FILE = 'incarnation'
const runs = new Map<string, string>()

/**
 * Which sandbox of this name it is: a UUID in its folder, written at its create (or the first time it is asked for,
 * for one made before there was one). null: there is no such sandbox.
 */
export function incarnationOf(name: string, dir: string | null = sandboxDir(name)): string | null {
  if (!dir) return null
  const file = path.join(dir, FILE)
  try { return fs.readFileSync(file, 'utf8').trim() || null } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  try { return newIncarnation(dir, false) } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null // its folder is gone
    throw err
  }
}

/** fresh: a new one even if the folder has one (a restore as new copies the old one's folder) */
export function newIncarnation(dir: string, fresh = true): string {
  const file = path.join(dir, FILE)
  const id = randomUUID()
  if (fresh) { fs.writeFileSync(file, `${id}\n`, { mode: 0o644 }); return id }
  try { fs.writeFileSync(file, `${id}\n`, { flag: 'wx', mode: 0o644 }); return id } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    return fs.readFileSync(file, 'utf8').trim()
  }
}

/** Its containers were just started: a new run */
export function newRun(name: string, dir?: string | null): Run | null {
  const incarnation = incarnationOf(name, dir)
  if (!incarnation) return null
  const revision = randomUUID()
  runs.set(name, revision)
  return { incarnation, revision }
}

/** The run it is in, as far as this process knows (one it started before this process: a revision of its own) */
export function runOf(name: string, dir?: string | null): Run | null {
  const incarnation = incarnationOf(name, dir)
  if (!incarnation) return null
  let revision = runs.get(name)
  if (!revision) { revision = randomUUID(); runs.set(name, revision) }
  return { incarnation, revision }
}

export function forgetRun(name: string): void { runs.delete(name) }
