import fs from 'fs'
import path from 'path'
import { CLAUDE_CODE_SUBDOMAIN } from './claudeCodeName'
import { appsDomain } from './domains'
import { publicTcp } from './publicPorts'
import { rawNameOf } from './naming'
import { readSandboxFileIfAny } from './sandboxFs'
import { sandboxParent } from './sandboxPaths'
import { parsePublicKey } from './sshKeyFormat'

/** What the web reads of a sandbox's claude-code container; its files are written in executor/claudeCode.ts. */

const SSH_USER = 'agent'
/** Its folder in the sandbox's own */
export const CLAUDE_CODE_DIR = 'inner/claude-code'

/** Its folder is there: one never prepared has no keys to change. */
export function claudeCodePrepared(name: string, usersDir = sandboxParent(name)): boolean {
  try { return fs.lstatSync(path.join(usersDir, name, CLAUDE_CODE_DIR)).isDirectory() } catch { return false }
}

/** Where to connect and which host keys to trust; null until prepareClaudeCode has run. */
export function claudeCodeInfo(name: string, usersDir = sandboxParent(name)): { address: string; user: 'agent'; host_keys: string[] } | null {
  const pub = readSandboxFileIfAny(path.join(usersDir, name), `${CLAUDE_CODE_DIR}/ssh_host_ed25519_key.pub`)
  if (pub === null) return null
  const parsed = parsePublicKey(pub)
  if ('error' in parsed) return null
  const raw = rawNameOf(name) ?? name
  return { address: publicTcp(`${raw}-${CLAUDE_CODE_SUBDOMAIN}-tcp.${appsDomain()}`), user: SSH_USER, host_keys: [parsed.line] }
}
