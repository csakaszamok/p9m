import { CLAUDE_CODE_SUBDOMAIN } from './claudeCodeName'
import fs from 'fs'
import path from 'path'
import yaml from 'js-yaml'
import { appsDomain } from './domains'
import { rawNameOf } from './naming'
import { sandboxParent } from './sandboxPaths'
import { generateSshKeyPair } from './sshKeygen'
import { parsePublicKey } from './sshKeys'
import { p9mVersion } from './repoInfo'
import { readSandboxFile, readSandboxFileIfAny, writeSandboxFile, writeSandboxFileAtomic } from './sandboxFs'
import { creatorTokensOf, listTokens, revokeToken } from './tokens'
import { composeUpInner, type SandboxExec } from './compose'

/**
 * The claude-code container of a sandbox: a compose project in <sandbox>/inner/claude-code (the sandbox's
 * /inner/claude-code, read-only), run on the sandbox's own Docker. Its sshd is what the Claude desktop app connects to.
 */

const SSH_USER = 'agent'
const PROJECT = 'p9m-claude'
const COMPOSE_IN_SANDBOX = '/inner/claude-code/compose.yml'

const folder = (name: string, usersDir: string) => path.join(usersDir, name, 'inner', 'claude-code')

function image(): string {
  const set = process.env.P9M_CLAUDE_CODE_IMAGE?.trim()
  if (set) return set
  const m = /^(\d+)\.(\d+)\./.exec(p9mVersion() ?? '')
  return `ghcr.io/csakaszamok/p9m-claude-code-ssh:${m ? `${m[1]}.${m[2]}` : 'latest'}`
}

function composeText(): string {
  return yaml.dump({
    services: {
      'p9m-claude-code': {
        image: image(),
        container_name: 'p9m-claude-code',
        // sshd is PID 1 and does not reap children
        init: true,
        restart: 'unless-stopped',
        ports: ['22122:22'],
        labels: { 'p9m.subdomain': CLAUDE_CODE_SUBDOMAIN, 'p9m.tcp': 'true', 'p9m.access': 'owner', 'p9m.hidden': 'true' },
        volumes: ['/var/run/docker.sock:/var/run/docker.sock', '/root/project:/home/agent/project', 'home:/home/agent', '/inner/claude-code:/p9m:ro'],
      },
    },
    volumes: { home: {} },
  }, { lineWidth: -1 })
}

function memoryText(name: string): string {
  const raw = rawNameOf(name) ?? name
  const domain = appsDomain()
  const scheme = (process.env.PUBLIC_URL ?? '').startsWith('https:') ? 'https' : 'http'
  return `# Purgatorium sandbox ${raw}

You run inside a Purgatorium (p9m) sandbox, a machine of its own with its own Docker; the user is on another computer.

- Never give the user a localhost or 127.0.0.1 address, nor a container's IP: their browser cannot reach them. Give the app's public address.
- Everything the user should open (an app, a page, a preview) runs in Docker, with its port published on all interfaces: \`-p <port>:<port>\` (\`8080:8080\`, not \`127.0.0.1:8080:8080\`), and it listens on 0.0.0.0 inside the container. A program started in this container itself is not reachable.
- The address, with a \`p9m.subdomain: <subdomain>\` label on the container: \`${scheme}://${raw}-<subdomain>.${domain}\`
- Without the label: \`${scheme}://${raw}-<project>-<container>-port<host port>.${domain}\` (the container name is \`<project>-<service>-1\` unless \`container_name\` is set).
- An answer that is a "Sandbox is waking up" page means the app is not ready yet: retry after a few seconds.

## When an outgoing connection fails

A sandbox's outgoing connections are filtered: in block mode (the default) only what is allowed gets out, in monitor mode most of it does and is recorded. A refused connection fails at once, with "could not resolve host" or a closed connection; nothing is held open.

When that happens:

- Look at \`http://egress.p9m\` (it works only inside a sandbox): what was refused lately, and how to ask. Outside a sandbox, use the MCP tool \`get_sandbox_egress\` (\`GET /sandboxes/:name/egress\`).
- Ask once for what you need, with host, port and a reason: \`POST http://egress.p9m/requests\` with \`{"host": "registry.npmjs.org", "port": 443, "reason": "npm install"}\`, or the MCP tool \`request_sandbox_egress\` (\`POST /sandboxes/:name/egress/requests\`).
- Tell the user what you asked for and why. The request waits for them in Purgatorium → the sandbox → **Outgoing**. Go on with other work.
- Do not retry a refused connection in a loop: it fails until the user allows it. Asking is limited too: 20 requests can wait at a time.
- Some addresses only an admin can allow (private ones, the host's own) and some nobody can (the admin's never list). \`get_sandbox_egress\` shows it as \`needs: "admin"\` on a waiting line; otherwise the user will tell you. Then do not ask again: tell the user an admin must allow it.
- Never look for a way round: no other DNS server, tunnel or proxy, do not connect to an IP address to get round a refused name. Do not ask the user to turn the firewall off.
- Ping passes only to the names and addresses an admin allowed ping to, UDP other than DNS never: do not rely on either; ask for a TCP address instead.
`
}

const REL = 'inner/claude-code'
const base = (name: string, usersDir: string) => path.join(usersDir, name)
/**
 * Which key each Claude desktop menu item put in: { <token id>: <public key> }. In the sandbox's own folder, outside
 * its /inner (the sandbox cannot change it), so the container's authorized_keys is always made from it again.
 */
const KEYS_RECORD = 'claude-code-keys.json'

const isPlainFile = (file: string): boolean => { try { return fs.lstatSync(file).isFile() } catch { return false } }

/**
 * Writes the project's files: compose.yml and CLAUDE.md every time, the host key only when missing, authorized_keys
 * from the live tokens' keys (an expired token's key goes here). The sandbox's root could once write its /inner (and
 * may have left a symlink there): no path below it is followed when it is a symlink (sandboxFs).
 */
export function prepareClaudeCode(name: string, usersDir = sandboxParent(name)): void {
  const root = base(name, usersDir)
  writeSandboxFile(root, `${REL}/compose.yml`, composeText(), 0o644)
  writeSandboxFile(root, `${REL}/CLAUDE.md`, memoryText(name), 0o644)
  const dir = folder(name, usersDir)
  // sshd reads authorized_keys as nobody; writeSandboxFile has just shown that the folder is a real one
  fs.chmodSync(dir, 0o755)
  const key = path.join(dir, 'ssh_host_ed25519_key')
  if (!isPlainFile(key) || !isPlainFile(`${key}.pub`)) {
    const { publicKey, privateKey } = generateSshKeyPair('p9m-claude-code')
    writeSandboxFile(root, `${REL}/ssh_host_ed25519_key`, privateKey, 0o600)
    writeSandboxFile(root, `${REL}/ssh_host_ed25519_key.pub`, `${publicKey}\n`, 0o644)
  }
  writeClaudeCodeKeys(name, usersDir)
}

/** The record; {} when there is none yet. Anything else that cannot be read throws: it is never taken for empty. */
function readKeys(root: string): Record<string, string> {
  let text: string
  try { text = readSandboxFile(root, KEYS_RECORD) } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new Error(`the claude-code key record cannot be read (${(err as NodeJS.ErrnoException).code ?? 'not a plain file'}): no key was changed`)
  }
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { parsed = null }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.values(parsed).some(v => typeof v !== 'string')) {
    throw new Error('the claude-code key record is not valid: no key was changed')
  }
  return parsed as Record<string, string>
}

/**
 * authorized_keys again, whole or not at all: the keys of the tokens that still reach the sandbox (creatorTokensOf),
 * each once. Those of revoked or expired tokens go from the record too. Returns how many keys it has.
 */
export function writeClaudeCodeKeys(name: string, usersDir = sandboxParent(name), now = new Date()): number {
  const root = base(name, usersDir)
  const record = readKeys(root)
  const live = creatorTokensOf(name, now)
  const kept: Record<string, string> = {}
  const lines = new Map<string, string>()
  for (const [tokenId, key] of Object.entries(record)) {
    if (!live.has(tokenId)) continue
    kept[tokenId] = key
    const parsed = parsePublicKey(key)
    if ('error' in parsed) continue
    const id = `${parsed.type} ${parsed.base64}`
    if (!lines.has(id)) lines.set(id, `${parsed.line}${parsed.comment ? ` ${parsed.comment}` : ''}`)
  }
  if (Object.keys(kept).length !== Object.keys(record).length) writeSandboxFileAtomic(root, KEYS_RECORD, JSON.stringify(kept, null, 2), 0o600)
  writeSandboxFileAtomic(root, `${REL}/authorized_keys`, [...lines.values()].map(l => `${l}\n`).join(''), 0o644)
  return lines.size
}

/**
 * A menu item's key (one per token) into the record, then authorized_keys again: it counts at once while the token
 * reaches the sandbox. added: false if that token had that key already.
 */
export function addClaudeCodeKey(name: string, tokenId: string, key: string, usersDir = sandboxParent(name)): { error: string } | { added: boolean } {
  const parsed = parsePublicKey(key)
  if ('error' in parsed) return parsed
  const root = base(name, usersDir)
  const record = readKeys(root)
  const had = record[tokenId] ? parsePublicKey(record[tokenId]) : null
  const added = !had || 'error' in had || had.type !== parsed.type || had.base64 !== parsed.base64
  if (added) {
    record[tokenId] = `${parsed.line}${parsed.comment ? ` ${parsed.comment}` : ''}`
    writeSandboxFileAtomic(root, KEYS_RECORD, JSON.stringify(record, null, 2), 0o600)
  }
  writeClaudeCodeKeys(name, usersDir)
  return { added }
}

/**
 * The keys of a token that replaced another (the menu item signed in again, the same key) go over to the new one, in
 * these sandboxes; before the old token is revoked, so they never stop working.
 */
export function moveClaudeCodeKeys(fromTokenId: string, toTokenId: string, sandboxes: string[]): void {
  forEachPrepared(sandboxes, (name, usersDir) => {
    const root = base(name, usersDir)
    const record = readKeys(root)
    if (record[fromTokenId] === undefined) return
    if (record[toTokenId] === undefined) record[toTokenId] = record[fromTokenId]
    delete record[fromTokenId]
    writeSandboxFileAtomic(root, KEYS_RECORD, JSON.stringify(record, null, 2), 0o600)
    writeClaudeCodeKeys(name, usersDir)
  })
}

/** authorized_keys again in these sandboxes (a token of theirs was revoked): its key goes at once */
export function refreshClaudeCodeKeys(sandboxes: string[]): void {
  forEachPrepared(sandboxes, (name, usersDir) => { writeClaudeCodeKeys(name, usersDir) })
}

/** revokeToken, then the token's key out of the claude-code containers of the sandboxes on its list, at once */
export function revokeTokenAndKeys(id: string, owner?: string): boolean {
  const sandboxes = listTokens().find(t => t.id === id)?.sandboxes ?? []
  if (!revokeToken(id, owner)) return false
  refreshClaudeCodeKeys(sandboxes)
  return true
}

/** Each sandbox that has a claude-code folder (one never prepared has nothing to change); one failing stops no other */
function forEachPrepared(sandboxes: string[], fn: (name: string, usersDir: string) => void): void {
  for (const name of new Set(sandboxes)) {
    try {
      const usersDir = sandboxParent(name)
      let st: fs.Stats | undefined
      try { st = fs.lstatSync(folder(name, usersDir)) } catch { /* never prepared */ }
      if (!st?.isDirectory()) continue
      fn(name, usersDir)
    } catch (err) {
      console.error(`[claude-code] ${name}: its keys were not updated: ${err instanceof Error ? err.message : err}`)
    }
  }
}

/** Where to connect and which host keys to trust; null until prepareClaudeCode has run. */
export function claudeCodeInfo(name: string, usersDir = sandboxParent(name)): { address: string; user: 'agent'; host_keys: string[] } | null {
  const pub = readSandboxFileIfAny(base(name, usersDir), `${REL}/ssh_host_ed25519_key.pub`)
  if (pub === null) return null
  const parsed = parsePublicKey(pub)
  if ('error' in parsed) return null
  const raw = rawNameOf(name) ?? name
  return { address: `${raw}-${CLAUDE_CODE_SUBDOMAIN}-tcp.${appsDomain()}:443`, user: SSH_USER, host_keys: [parsed.line] }
}

/** The files, then the container up on the sandbox's Docker (brings it back after `docker rm -f`). */
export async function ensureClaudeCode(name: string, opts: { exec: SandboxExec }): Promise<void> {
  prepareClaudeCode(name)
  await composeUpInner(name, PROJECT, opts, COMPOSE_IN_SANDBOX)
}
