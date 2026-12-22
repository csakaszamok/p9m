import fs from 'fs'
import path from 'path'
import { writeFileAtomic } from '../atomicWrite'
import { executorFile } from '../dataPaths'
import { readSandboxFileIfAny, writeSandboxFile } from '../sandboxFs'
import { listSandboxDirs, sandboxParent } from '../sandboxPaths'
import { hasGeneratedKey, keyFile, sandboxHasSsh, whichSandbox } from '../sandboxSsh'
import { generateSshKeyPair } from '../sshKeygen'
import { parsePublicKey } from '../sshKeyFormat'

/** Which keys open a sandbox with SSH. The owner's own come with the call: their store is the web's. */

/**
 * One more key for this sandbox only (ssh-extra-keys, as POST /sandboxes' ssh_keys), then authorized_keys again; nothing
 * when it is there already. The key is checked first: it goes into sshd's file.
 */
export function addSandboxKey(name: string, key: string, ownerKeys: string[], usersDir = sandboxParent(name)): { error: string } | { added: boolean } {
  if (!sandboxHasSsh(name, usersDir)) return { error: 'the sandbox has no SSH (made before SSH came)' }
  const parsed = parsePublicKey(key)
  if ('error' in parsed) return parsed
  const extraFile = path.join(usersDir, name, 'ssh-extra-keys')
  const extra = fs.existsSync(extraFile) ? fs.readFileSync(extraFile, 'utf8').split('\n').map(l => l.trim()).filter(Boolean) : []
  if (extra.some(l => l === parsed.line || l.startsWith(`${parsed.line} `))) return { added: false }
  const line = parsed.comment ? `${parsed.line} ${parsed.comment}` : parsed.line
  fs.writeFileSync(extraFile, [...extra, line].map(l => `${l}\n`).join(''))
  writeAuthorizedKeys(name, ownerKeys, usersDir)
  return { added: true }
}

/** authorized_keys = the owner's keys (a line each, named) + the keys given when the sandbox was created. sshd reads it on every login. */
export function writeAuthorizedKeys(name: string, ownerKeys: string[], usersDir = sandboxParent(name)): number {
  const dir = path.join(usersDir, name)
  const extraFile = path.join(dir, 'ssh-extra-keys')
  const extra = fs.existsSync(extraFile) ? fs.readFileSync(extraFile, 'utf8').split('\n').map(l => l.trim()).filter(Boolean) : []
  const genPub = path.join(dir, 'ssh-key.pub')
  const generated = fs.existsSync(genPub) ? [fs.readFileSync(genPub, 'utf8').trim()].filter(Boolean) : []
  const lines = [...ownerKeys, ...extra, ...generated]
  // In place, not tmp + rename: the sandbox has this one file bind-mounted, and such a mount follows
  // the file, not the path — after a rename a running sandbox (Linux engine) would keep the old keys.
  // sshd reads it on every login, so the worst case is one login during the write.
  fs.writeFileSync(path.join(dir, 'authorized_keys'), lines.map(l => `${l}\n`).join(''))
  return lines.length
}

/**
 * Once, at the first start of a release that reads the owner as they are: before 0.26 a sandbox of a$b was taken for one
 * of a$$b, as its file has it, and that user's keys went into it. So the owner's lines go; the sandbox's own stay. The
 * keys of its owner come with the next change of their list (they are the login service's: none are here to put in).
 */
export function rewriteDollarOwners(): void {
  const done = executorFile('dollar-owners.json')
  let left: string[] | null = null // null: never done
  try { left = (JSON.parse(fs.readFileSync(done, 'utf8')) as { left: string[] }).left } catch { /* the first time */ }
  const failed: string[] = []
  for (const { name, dir } of left?.length === 0 ? [] : listSandboxDirs()) {
    const usersDir = path.dirname(dir)
    if ((left && !left.includes(name)) || !whichSandbox(name, usersDir)?.owner.includes('$$') || !sandboxHasSsh(name, usersDir)) continue
    try {
      writeAuthorizedKeys(name, [], usersDir)
      console.log(`[executor] ${name}: its owner's SSH keys were taken out once (a $ in the owner's address: another user's may have been among them). They come back when the owner adds or deletes a key on the SSH keys page`)
    } catch (err) {
      failed.push(name)
      console.warn(`[executor] ${name}: another user's SSH keys may still open it (a $ in its owner's address), tried again at the next start: ${err instanceof Error ? err.message : err}`)
    }
  }
  if (left && left.length === failed.length) return
  try { writeFileAtomic(done, JSON.stringify({ left: failed })) } catch (err) { console.warn(`[executor] ${done} could not be written: ${err instanceof Error ? err.message : err}`) }
}

/** The sandbox's own key pair (for users who have none): the public half goes into authorized_keys, after the rest. */
export function createGeneratedKey(name: string, usersDir = sandboxParent(name)): string {
  if (hasGeneratedKey(name, usersDir)) throw new Error('exists')
  const { publicKey, privateKey } = generateSshKeyPair()
  // Not the web's to read: it asks for it as whoever wants it (sandbox.generatedKey)
  writeSandboxFile(path.join(usersDir, name), path.basename(keyFile(name, usersDir)), privateKey, 0o600)
  fs.writeFileSync(`${keyFile(name, usersDir)}.pub`, `${publicKey}\n`)
  fs.appendFileSync(path.join(usersDir, name, 'authorized_keys'), `${publicKey}\n`)
  return privateKey
}

/** Its private half; null when there is none */
export function readGeneratedKey(name: string, usersDir = sandboxParent(name)): string | null {
  return readSandboxFileIfAny(path.join(usersDir, name), path.basename(keyFile(name, usersDir)))
}
