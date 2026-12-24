import fs from 'fs'
import path from 'path'
import { writeFileDurable } from '../atomicWrite'
import { executorFile } from '../dataPaths'
import { overwriteSandboxFile, readSandboxFileIfAny, shortenSandboxFile, writeSandboxFile } from '../sandboxFs'
import { listSandboxDirs, sandboxParent } from '../sandboxPaths'
import { writtenIdentity } from '../sandboxIdentity'
import { hasGeneratedKey, keyFile, sandboxHasSsh } from '../sandboxSsh'
import { generateSshKeyPair } from '../sshKeygen'
import { isShortRsa, keyForLog, parsePublicKey } from '../sshKeyFormat'

/** Which keys open a sandbox with SSH. The owner's own come with the call: their store is the web's. */

/**
 * One more key for this sandbox only (ssh-extra-keys, as POST /sandboxes' ssh_keys), then authorized_keys again, also
 * when it is there already: that write may have failed the last time. The key is checked first: it goes into sshd's file.
 */
export function addSandboxKey(name: string, key: string, ownerKeys: string[], usersDir = sandboxParent(name)): { error: string } | { added: boolean } {
  if (!sandboxHasSsh(name, usersDir)) return { error: 'the sandbox has no SSH (made before SSH came)' }
  const parsed = parsePublicKey(key)
  if ('error' in parsed) return parsed
  const extraFile = path.join(usersDir, name, 'ssh-extra-keys')
  const extra = fs.existsSync(extraFile) ? fs.readFileSync(extraFile, 'utf8').split('\n').map(l => l.trim()).filter(Boolean) : []
  const added = !extra.some(l => l === parsed.line || l.startsWith(`${parsed.line} `))
  const line = parsed.comment ? `${parsed.line} ${parsed.comment}` : parsed.line
  if (added) overwriteSandboxFile(path.join(usersDir, name), 'ssh-extra-keys', [...extra, line].map(l => `${l}\n`).join(''))
  writeAuthorizedKeys(name, ownerKeys, usersDir)
  return { added }
}

/** authorized_keys = the owner's keys (a line each, named) + the keys given when the sandbox was created. sshd reads it on every login. */
export function writeAuthorizedKeys(name: string, ownerKeys: string[], usersDir = sandboxParent(name)): number {
  const lines = keysOf(name, ownerKeys, usersDir)
  // In place, not tmp + rename: the sandbox has this one file bind-mounted, and such a mount follows
  // the file, not the path — after a rename a running sandbox (Linux engine) would keep the old keys.
  // sshd reads it on every login, so the worst case is one login during the write.
  overwriteSandboxFile(path.join(usersDir, name), 'authorized_keys', lines.map(l => `${l}\n`).join(''))
  return lines.length
}

/** The lines of authorized_keys that are none of those above go, and none is added; without any the file stays as it is */
export function takeOutRemovedKeys(name: string, ownerKeys: string[], usersDir = sandboxParent(name)): { count: number; removed: number } {
  // The key alone: its name may have been written otherwise
  const keyOf = (line: string) => line.trim().split(/\s+/, 2).join(' ')
  const good = new Set(keysOf(name, ownerKeys, usersDir).map(keyOf))
  let count = 0, removed = 0
  // Without the file no key opens it
  if (!fs.existsSync(path.join(usersDir, name, 'authorized_keys'))) return { count, removed }
  shortenSandboxFile(path.join(usersDir, name), 'authorized_keys', text => {
    const all = text.split('\n').filter(l => l.trim()), kept = all.filter(l => good.has(keyOf(l)))
    count = kept.length
    removed = all.length - kept.length
    return removed ? kept.map(l => `${l}\n`).join('') : null
  })
  return { count, removed }
}

/** The keys that open it: its owner's, those it was made with, and the generated one */
function keysOf(name: string, ownerKeys: string[], usersDir: string): string[] {
  const dir = path.join(usersDir, name)
  const extraFile = path.join(dir, 'ssh-extra-keys')
  const extra = fs.existsSync(extraFile) ? fs.readFileSync(extraFile, 'utf8').split('\n').map(l => l.trim()).filter(Boolean) : []
  const genPub = path.join(dir, 'ssh-key.pub')
  const generated = fs.existsSync(genPub) ? [fs.readFileSync(genPub, 'utf8').trim()].filter(Boolean) : []
  const all = [...ownerKeys, ...extra, ...generated], lines = all.filter(l => !isShortRsa(l)), short = all.filter(isShortRsa)
  if (short.length) console.warn(`[ssh-keys] ${name}: RSA keys under 2048 bits left out: ${short.map(keyForLog).join(', ')}`)
  return lines
}

/**
 * At each start: RSA keys too short, from before they were refused, out of every sandbox. From the file itself, so it
 * needs nobody's list of keys; the log names each, since one given to a sandbox only is on no list its owner sees. One
 * sandbox failing stops no other.
 */
export function dropShortKeys(): void {
  for (const { name, dir } of listSandboxDirs()) {
    try {
      let short: string[] = []
      shortenSandboxFile(dir, 'authorized_keys', text => {
        const all = text.split('\n').filter(l => l.trim())
        short = all.filter(isShortRsa)
        return short.length ? all.filter(l => !isShortRsa(l)).map(l => `${l}\n`).join('') : null
      })
      if (short.length) console.warn(`[ssh-keys] ${name}: RSA keys under 2048 bits taken out: ${short.map(keyForLog).join(', ')}`)
    } catch (err) {
      // No SSH in it (made before SSH came), or a folder that is no sandbox
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
      console.error(`[ssh-keys] ${name}: RSA keys under 2048 bits may still open it: ${err instanceof Error ? err.message : err}`)
    }
  }
}

/**
 * Once, at the first start of a release that reads the owner as they are: before 0.26 a sandbox of a$b was taken for one
 * of a$$b, as its file has it, and that user's keys went into it. So the owner's lines go; the sandbox's own stay. The
 * keys of its owner come with the next change of their list (they are the login service's: none are here to put in).
 * Noted before each one, not after: taken out a second time, the keys its owner has added since would go.
 */
export function rewriteDollarOwners(): void {
  const done = executorFile('dollar-owners.json')
  const why = (err: unknown) => err instanceof Error ? err.message : String(err)
  const note = (left: string[]) => writeFileDurable(done, JSON.stringify({ left }))
  // As the file has it: there a $ is $$
  const dollars = (name: string, usersDir: string) => {
    try { return !!writtenIdentity(fs.readFileSync(path.join(usersDir, name, 'docker-compose.yml'), 'utf8')).owner?.includes('$$') } catch { return false }
  }
  let left: string[] | null = null // null: never done
  try {
    const was = (JSON.parse(fs.readFileSync(done, 'utf8')) as { left?: unknown } | null)?.left
    if (!Array.isArray(was)) throw new Error('no list in it')
    left = was as string[]
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`[executor] ${done} cannot be read (${why(err)}): SSH keys of sandboxes whose owner's address has a $ are left as they are. If this was never done here, another user's may be among them: delete that file, then docker compose up -d`)
      return
    }
  }
  const todo = left?.length === 0 ? [] : listSandboxDirs().map(({ name, dir }) => ({ name, usersDir: path.dirname(dir) }))
    .filter(({ name, usersDir }) => (!left || left.includes(name)) && dollars(name, usersDir) && sandboxHasSsh(name, usersDir))
  const failed: string[] = []
  for (const [i, { name, usersDir }] of todo.entries()) {
    const others = [...failed, ...todo.slice(i + 1).map(t => t.name)]
    try { note(others) } catch (err) {
      console.warn(`[executor] ${name}: another user's SSH keys may still open it (a $ in its owner's address). They are left there, as ${done} could not be written; tried again at the next start: ${why(err)}`)
      failed.push(name)
      continue
    }
    try {
      writeAuthorizedKeys(name, [], usersDir)
      console.log(`[executor] ${name}: its owner's SSH keys were taken out once (a $ in the owner's address: another user's may have been among them). They come back when the owner adds or deletes a key on the SSH keys page`)
    } catch (err) {
      failed.push(name)
      console.warn(`[executor] ${name}: another user's SSH keys may still open it (a $ in its owner's address), tried again at the next start: ${why(err)}`)
    }
  }
  if (left?.length === 0) return
  try { note(failed) } catch (err) { console.warn(`[executor] ${done} could not be written: ${why(err)}`) }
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
