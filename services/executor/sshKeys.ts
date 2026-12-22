import fs from 'fs'
import path from 'path'
import { writeSandboxFile } from '../sandboxFs'
import { sandboxParent } from '../sandboxPaths'
import { WEB_READS } from '../webUser'
import { hasGeneratedKey, keyFile, sandboxHasSsh } from '../sandboxSsh'
import { generateSshKeyPair } from '../sshKeygen'
import { isShortRsa, parsePublicKey } from '../sshKeys'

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
  const all = [...ownerKeys, ...extra, ...generated], lines = all.filter(l => !isShortRsa(l))
  if (lines.length < all.length) console.warn(`[ssh-keys] ${name}: ${all.length - lines.length} RSA key(s) under 2048 bits left out`)
  // In place, not tmp + rename: the sandbox has this one file bind-mounted, and such a mount follows
  // the file, not the path — after a rename a running sandbox (Linux engine) would keep the old keys.
  // sshd reads it on every login, so the worst case is one login during the write.
  fs.writeFileSync(path.join(dir, 'authorized_keys'), lines.map(l => `${l}\n`).join(''))
  return lines.length
}

/** The sandbox's own key pair (for users who have none): the public half goes into authorized_keys, after the rest. */
export function createGeneratedKey(name: string, usersDir = sandboxParent(name)): string {
  if (hasGeneratedKey(name, usersDir)) throw new Error('exists')
  const { publicKey, privateKey } = generateSshKeyPair()
  // The web shows it to the owner
  writeSandboxFile(path.join(usersDir, name), path.basename(keyFile(name, usersDir)), privateKey, WEB_READS)
  fs.writeFileSync(`${keyFile(name, usersDir)}.pub`, `${publicKey}\n`)
  fs.appendFileSync(path.join(usersDir, name, 'authorized_keys'), `${publicKey}\n`)
  return privateKey
}
