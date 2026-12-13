import fs from 'fs'
import path from 'path'
import yaml from 'js-yaml'
import { appsDomain } from './domains'
import { rawNameOf } from './naming'
import { sandboxParent } from './sandboxPaths'
import { generateSshKeyPair } from './sshKeygen'
import { parsePublicKey } from './sshKeys'
import { p9mVersion } from './repoInfo'
import { readSandboxFileIfAny, writeSandboxFile, writeSandboxFileAtomic } from './sandboxFs'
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
        labels: { 'p9m.subdomain': 'claude', 'p9m.tcp': 'true', 'p9m.access': 'owner', 'p9m.hidden': 'true' },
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
`
}

const REL = 'inner/claude-code'
const base = (name: string, usersDir: string) => path.join(usersDir, name)

const isPlainFile = (file: string): boolean => { try { return fs.lstatSync(file).isFile() } catch { return false } }

/**
 * Writes the project's files: compose.yml and CLAUDE.md every time, the host key and an empty authorized_keys only when
 * missing. The sandbox can write its /inner: no path below it is followed when it is a symlink (sandboxFs).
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
  if (!isPlainFile(path.join(dir, 'authorized_keys'))) writeSandboxFile(root, `${REL}/authorized_keys`, '', 0o644)
}

/** Adds one public key to the container's authorized_keys (new keys count at once); added: false if it is there. */
export function addClaudeCodeKey(name: string, key: string, usersDir = sandboxParent(name)): { error: string } | { added: boolean } {
  const parsed = parsePublicKey(key)
  if ('error' in parsed) return parsed
  const root = base(name, usersDir)
  const text = readSandboxFileIfAny(root, `${REL}/authorized_keys`) ?? ''
  const known = text.split('\n').some(l => {
    const [type, base64] = l.trim().split(/\s+/)
    return type === parsed.type && base64 === parsed.base64
  })
  if (known) return { added: false }
  writeSandboxFileAtomic(root, `${REL}/authorized_keys`, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${parsed.line}${parsed.comment ? ` ${parsed.comment}` : ''}\n`, 0o644)
  return { added: true }
}

/** Where to connect and which host keys to trust; null until prepareClaudeCode has run. */
export function claudeCodeInfo(name: string, usersDir = sandboxParent(name)): { address: string; user: 'agent'; host_keys: string[] } | null {
  const pub = readSandboxFileIfAny(base(name, usersDir), `${REL}/ssh_host_ed25519_key.pub`)
  if (pub === null) return null
  const parsed = parsePublicKey(pub)
  if ('error' in parsed) return null
  const raw = rawNameOf(name) ?? name
  return { address: `${raw}-claude-tcp.${appsDomain()}:443`, user: SSH_USER, host_keys: [parsed.line] }
}

/** The files, then the container up on the sandbox's Docker (brings it back after `docker rm -f`). */
export async function ensureClaudeCode(name: string, opts: { exec: SandboxExec }): Promise<void> {
  prepareClaudeCode(name)
  await composeUpInner(name, PROJECT, opts, COMPOSE_IN_SANDBOX)
}
