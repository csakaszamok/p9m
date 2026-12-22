import fs from 'fs'
import path from 'path'
import yaml from 'js-yaml'
import { readLabel } from './naming'
import { parsePublicKey } from './sshKeyFormat'
import { sandboxParent } from './sandboxPaths'

// A label not quoted in the file is what YAML makes of it: a time is a Date, and two reads are two objects
const textOf = (v: unknown): string | null => v == null ? null : v instanceof Date ? v.toISOString() : String(v)

function labelsOf(name: string, usersDir: string): Record<string, string> {
  try {
    const c = yaml.load(fs.readFileSync(path.join(usersDir, name, 'docker-compose.yml'), 'utf8')) as { services?: { sandbox?: { labels?: Record<string, string> } } } | null
    return c?.services?.sandbox?.labels ?? {}
  } catch { return {} }
}

/** Created with SSH (runtime label p9m.ssh): sandboxes from before have no sshd. */
export function sandboxHasSsh(name: string, usersDir = sandboxParent(name)): boolean {
  return String(readLabel(labelsOf(name, usersDir), 'ssh')) === 'true'
}

/** As in Docker's label: a $ of it is $$ in the file */
export function sandboxOwner(name: string, usersDir = sandboxParent(name)): string | null {
  return textOf(readLabel(labelsOf(name, usersDir), 'owner'))?.replaceAll('$$', '$') ?? null
}

/** Which sandbox of a name it is: a name can be another one's later, also another user's. Both as its compose file has them (a $ in the owner is $$ there): only for comparing */
export interface WhichSandbox { owner: string; created: string | null }
/** From its compose file, which it cannot write; null: there is none of this name (or it cannot be told) */
export function whichSandbox(name: string, usersDir = sandboxParent(name)): WhichSandbox | null {
  const labels = labelsOf(name, usersDir)
  if (!Object.keys(labels).length) return null
  return { owner: textOf(readLabel(labels, 'owner')) ?? 'admin', created: textOf(readLabel(labels, 'created_at')) }
}

export function sshKeyCount(name: string, usersDir = sandboxParent(name)): number {
  try { return fs.readFileSync(path.join(usersDir, name, 'authorized_keys'), 'utf8').split('\n').filter(l => l.trim()).length } catch { return 0 }
}

/**
 * The public host keys of the sandbox's sshd (none until it first starts): what known_hosts needs. The sandbox writes
 * this folder, so no link is followed, not much is read, and only a public key is passed on.
 */
export function sshHostKeys(name: string, usersDir = sandboxParent(name)): string[] {
  return ['ed25519', 'ecdsa', 'rsa'].flatMap(type => {
    let fd: number | undefined
    try {
      const file = path.join(usersDir, name, 'ssh-host-keys', `ssh_host_${type}_key.pub`)
      if (!fs.lstatSync(file).isFile()) return []
      fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0))
      const buf = Buffer.alloc(4096)
      const key = parsePublicKey(buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0)))
      return 'error' in key ? [] : [key.line]
    } catch { return [] } finally { if (fd !== undefined) fs.closeSync(fd) }
  })
}

export const keyFile = (name: string, usersDir: string) => path.join(usersDir, name, 'ssh-key')

export function hasGeneratedKey(name: string, usersDir = sandboxParent(name)): boolean {
  return fs.existsSync(keyFile(name, usersDir))
}

export function readGeneratedKey(name: string, usersDir = sandboxParent(name)): string | null {
  try { return fs.readFileSync(keyFile(name, usersDir), 'utf8') } catch { return null }
}
