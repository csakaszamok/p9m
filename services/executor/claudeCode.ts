import fs from 'fs'
import path from 'path'
import yaml from 'js-yaml'
import { CLAUDE_CODE_DIR } from '../claudeCode'
import { CLAUDE_CODE_SUBDOMAIN } from '../claudeCodeName'
import { composeUpInner, innerDockerCmd, runInner, type SandboxExec } from '../compose'
import { appsDomain } from '../domains'
import { rawNameOf } from '../naming'
import { publicHost, publicScheme } from '../publicPorts'
import { readSandboxFile, readSandboxFileIfAny, writeSandboxFile, writeSandboxFileAtomic } from '../sandboxFs'
import { sandboxParent } from '../sandboxPaths'
import { generateSshKeyPair } from '../sshKeygen'
import { parsePublicKey } from '../sshKeyFormat'
import { p9mVersion } from '../version'

/**
 * The claude-code container of a sandbox: a compose project in <sandbox>/inner/claude-code (the sandbox's
 * /inner/claude-code, read-only), run on the sandbox's own Docker. Its sshd is what the Claude desktop app connects to.
 */

const PROJECT = 'p9m-claude'
const CONTAINER = 'p9m-claude-code'
const COMPOSE_IN_SANDBOX = '/inner/claude-code/compose.yml'

const folder = (name: string, usersDir: string) => path.join(usersDir, name, 'inner', 'claude-code')

function image(): string {
  const set = process.env.P9M_CLAUDE_CODE_IMAGE?.trim()
  if (set) return set
  const m = /^(\d+)\.(\d+)\.\d+(-preview)?/.exec(p9mVersion() ?? '')
  // A preview's image has its own version as its only tag
  return `ghcr.io/csakaszamok/p9m-claude-code-ssh:${!m ? 'latest' : m[3] ? m[0] : `${m[1]}.${m[2]}`}`
}

function composeText(): string {
  return yaml.dump({
    services: {
      'p9m-claude-code': {
        image: image(),
        container_name: CONTAINER,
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
  const scheme = publicScheme()
  // With the port: these are the addresses it gives the user
  const domain = publicHost(appsDomain(), scheme)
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
- Do not retry a refused connection in a loop: it fails until the user allows it. Asking is limited too: 20 requests can wait at a time. What \`get_sandbox_egress\` lists under \`refused\` was refused by hand: ask for it again only with a new reason.
- Some addresses only an admin can allow (private ones, the host's own) and some nobody can (the admin's never list). \`get_sandbox_egress\` shows it as \`needs: "admin"\` on a waiting line; otherwise the user will tell you. Then do not ask again: tell the user an admin must allow it.
- Never look for a way round: no other DNS server, tunnel or proxy, do not connect to an IP address to get round a refused name. Do not ask the user to turn the firewall off.
- Ping passes only to the names and addresses an admin allowed ping to, UDP other than DNS never: do not rely on either; ask for a TCP address instead.
`
}

const REL = CLAUDE_CODE_DIR
const base = (name: string, usersDir: string) => path.join(usersDir, name)
/**
 * Which key each Claude desktop menu item put in: { <token id>: <public key> }. In the sandbox's own folder, outside
 * its /inner (the sandbox cannot change it), so the container's authorized_keys is always made from it again.
 */
const KEYS_RECORD = 'claude-code-keys.json'

const isPlainFile = (file: string): boolean => { try { return fs.lstatSync(file).isFile() } catch { return false } }

/**
 * Writes the project's files: compose.yml and CLAUDE.md every time, the host key only when missing. Its keys
 * are updateClaudeCodeKeys', which the web asks for before (it knows the live tokens). The sandbox's root could
 * once write its /inner (and may have left a symlink there): no path below it is followed when it is a symlink
 * (sandboxFs).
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
 * The keys of its container, whole or not at all. add: a menu item's key (one per token) into the record; added: false
 * if that token had that key already. move: the key of a token that another one replaced goes over to it. Then
 * authorized_keys again: the keys of liveTokens, the tokens that reach the sandbox now, each once; those of any other
 * token go from the record too. count: how many it has; removed, when it only takes away: how many it had before and
 * has no more, by the file its sshd reads.
 */
export function updateClaudeCodeKeys(
  name: string, { add, move, liveTokens }: { add?: { tokenId: string; key: string }; move?: { from: string; to: string }; liveTokens: string[] }, usersDir = sandboxParent(name),
): { added?: boolean; count: number; removed?: number } | { error: string } {
  const parsed = add && parsePublicKey(add.key)
  if (parsed && 'error' in parsed) return parsed
  const root = base(name, usersDir)
  const record = new Map(Object.entries(readKeys(root)))
  let added = false, changed = false
  if (add && parsed) {
    const old = record.get(add.tokenId)
    const had = old ? parsePublicKey(old) : null
    added = !had || 'error' in had || had.type !== parsed.type || had.base64 !== parsed.base64
    if (added) { record.set(add.tokenId, `${parsed.line}${parsed.comment ? ` ${parsed.comment}` : ''}`); changed = true }
  }
  const moved = move && record.get(move.from)
  if (move && moved !== undefined) {
    if (!record.has(move.to)) record.set(move.to, moved)
    record.delete(move.from)
    changed = true
  }
  const live = new Set(liveTokens)
  const lines = new Map<string, string>()
  for (const [tokenId, key] of [...record]) {
    if (!live.has(tokenId)) { record.delete(tokenId); changed = true; continue }
    const k = parsePublicKey(key)
    if ('error' in k) continue
    const id = `${k.type} ${k.base64}`
    if (!lines.has(id)) lines.set(id, `${k.line}${k.comment ? ` ${k.comment}` : ''}`)
  }
  if (changed) writeSandboxFileAtomic(root, KEYS_RECORD, JSON.stringify(Object.fromEntries(record), null, 2), 0o600)
  const file = `${REL}/authorized_keys`, now = new Set(lines.values())
  const removed = (readSandboxFileIfAny(root, file) ?? '').split('\n').filter(l => l && !now.has(l)).length
  writeSandboxFileAtomic(root, file, [...now].map(l => `${l}\n`).join(''), 0o644)
  return { ...(add ? { added } : {}), count: lines.size, ...(add || move ? {} : { removed }) }
}

/** How long a container goes on with the image it has before the pull of the new one is tried again */
const PULL_AGAIN_MS = 60 * 60_000
/** The image each sandbox's Docker could not pull, when that was last tried and what was said. In memory: a restart tries again. */
const notPulled = new Map<string, { image: string; at: number; note: string }>()

const RUNNING = innerDockerCmd(['ps', '-q', '--filter', `label=com.docker.compose.project=${PROJECT}`, '--filter', `name=^/?${CONTAINER}$`, '--filter', 'status=running'])
const runs = (r: { code: number; stdout: string }) => r.code === 0 && !!r.stdout.trim()

/** An error's last line, for a log line and a note: the sandbox's words, so no control characters and not too long. */
function lastLine(err: unknown): string {
  const text = (err instanceof Error ? err.message : String(err)).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
  const line = text.split(/[\r\n]+/).map(l => l.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').trim()).filter(Boolean).at(-1) ?? ''
  return line.slice(0, 300).replace(/[.\s]+$/, '')
}

/** What was not pulled and why (the sandbox's own words, so quoted), and what to allow if it was the firewall: ghcr.io's
 * layers come from another host of GitHub's. */
function pullNote(ref: string, why = ''): string {
  const registry = ref.split('/')[0]
  const hosts = registry === 'ghcr.io' ? 'ghcr.io and pkg-containers.githubusercontent.com'
    : ref.includes('/') && /[.:]/.test(registry) ? registry : "the image's registry"
  return `The image ${ref} could not be pulled in the sandbox.${why && ` Docker said: "${why.replaceAll('"', "'")}".`} Often that is its outgoing firewall: then allow ${hosts} under Outgoing on the sandbox's page in Purgatorium.`
}

/**
 * The files, then the container up on the sandbox's Docker (brings it back after `docker rm -f`). After an upgrade its
 * image is a new one, which the sandbox may not be able to pull (its firewall): a container that runs then goes on as it
 * is, and note says why and what to allow. Compose pulls before it touches a container, so it is still there after a failed pull.
 */
export async function ensureClaudeCode(name: string, opts: { exec: SandboxExec; now?: () => number }): Promise<{ note?: string }> {
  prepareClaudeCode(name)
  const now = opts.now ?? Date.now
  const ref = image()
  const last = notPulled.get(name)
  const known = last?.image === ref
  // Every new connection asks: not each of them waits for a pull that fails
  if (known && now() - last.at < PULL_AGAIN_MS && runs(await runInner(name, RUNNING, opts))) return { note: last.note }
  try { await composeUpInner(name, PROJECT, opts, COMPOSE_IN_SANDBOX) } catch (err) {
    // By what the sandbox's Docker has, not by the error's words: a pull fails in many ways. Asked once, without waiting
    const ask = (cmd: string[]) => opts.exec(name, cmd).catch(() => ({ code: -1, stdout: '', stderr: '' }))
    const there = await ask(innerDockerCmd(['image', 'inspect', '--format', '{{.Id}}', ref]))
    if (there.code === 0 || !/no such image/i.test(there.stderr)) throw err
    if (!runs(await ask(RUNNING))) throw new Error(`${err instanceof Error ? err.message : err}\n${pullNote(ref)}`)
    const note = pullNote(ref, lastLine(err))
    if (!known) console.warn(`[claude-code] ${name}: its container goes on with the image it has. ${note}`)
    notPulled.set(name, { image: ref, at: now(), note })
    return { note }
  }
  notPulled.delete(name)
  return {}
}
