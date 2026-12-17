import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomic } from './atomicWrite'
import { sandboxParent } from './sandboxPaths'
import type { SandboxExec } from './compose'

/**
 * Whether a long-lived Claude login is stored in a sandbox: what /login leaves in ~/.claude/.credentials.json, with a
 * refresh token. Everything that runs in the sandbox can read it, so its panel says so and can remove it. The check
 * runs in the sandbox and answers yes, no or unknown: the login itself never comes to Purgatorium, and nothing the
 * sandbox prints is logged. Only a notice: root in the sandbox can hide the file.
 */

export interface ClaudeLogin { stored: boolean; checked_at: string }

// p9m-claude-code: the Claude desktop app's; claude: /p9m:teleport's and the claude-code* templates'
const CONTAINERS = ['p9m-claude-code', 'claude']
const CREDENTIALS = '/home/agent/.claude/.credentials.json'

/**
 * A line per container. Only claudeAiOauth's refresh token counts: the desktop app's sign-in has none, and the logins
 * of MCP servers are in the same file. No container: no; one that is stopped, or a Docker that does not answer: unknown.
 */
export const CHECK_SCRIPT = `for c in ${CONTAINERS.join(' ')}; do
  if ! r=$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null); then
    if docker info >/dev/null 2>&1; then echo "$c no"; else echo "$c unknown"; fi
    continue
  fi
  [ "$r" = true ] || { echo "$c unknown"; continue; }
  docker exec -u root "$c" sh -c 'f=${CREDENTIALS}; [ -e "$f" ] || exit 3; [ -r "$f" ] || exit 5; tr -d "\\n" < "$f" | grep -Eq "\\"claudeAiOauth\\"[[:space:]]*:[[:space:]]*[{][^}]*\\"refreshToken\\"[[:space:]]*:[[:space:]]*\\"[^\\"]+\\"" && exit 4; exit 3' >/dev/null 2>&1
  case $? in 4) echo "$c yes";; 3) echo "$c no";; *) echo "$c unknown";; esac
done`

/** Fails unless the file is gone from each of the two containers that runs. */
export const REMOVE_SCRIPT = `rc=0
for c in ${CONTAINERS.join(' ')}; do
  if ! r=$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null); then
    docker info >/dev/null 2>&1 || rc=1
    continue
  fi
  [ "$r" = true ] || continue
  docker exec -u root "$c" sh -c 'rm -f ${CREDENTIALS}' >/dev/null 2>&1 || rc=1
done
exit $rc`

const FILE = 'claude-login.json'
const EVERY_MS = 60_000
const GIVE_UP_MS = 30_000

const dirOf = (name: string) => path.join(sandboxParent(name), name)

/** The last state a check found; null before the first. */
export function claudeLoginOf(name: string): ClaudeLogin | null {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dirOf(name), FILE), 'utf8')) as Partial<ClaudeLogin>
    return typeof j.stored === 'boolean' && typeof j.checked_at === 'string' ? { stored: j.stored, checked_at: j.checked_at } : null
  } catch { return null }
}

type Opts = { exec?: SandboxExec; now?: () => number }

/** Runs a script in the sandbox; null when it failed, or did not end in time. */
async function inSandbox(name: string, script: string, exec?: SandboxExec): Promise<string | null> {
  let t: NodeJS.Timeout | undefined
  try {
    const run = exec ?? (await import('./docker')).execRun
    const late = new Promise<null>(r => { t = setTimeout(() => r(null), GIVE_UP_MS) })
    const r = await Promise.race([run(name, ['timeout', '20', 'sh', '-c', script]), late])
    return r && r.code === 0 ? r.stdout : null
  } catch { return null } finally { clearTimeout(t) }
}

/** true, false, or null when it cannot be told. */
function parse(out: string | null): boolean | null {
  const lines = (out ?? '').split('\n').map(l => l.trim())
  if (CONTAINERS.some(c => lines.includes(`${c} yes`))) return true
  return CONTAINERS.every(c => lines.includes(`${c} no`)) ? false : null
}

// Per sandbox: when a check last began, the one that runs now, and how many removals there were (a check that began
// before one saw the old file)
const began = new Map<string, number>()
const running = new Map<string, Promise<void>>()
const removals = new Map<string, number>()
const removed = (name: string) => { removals.set(name, (removals.get(name) ?? 0) + 1) }

async function check(name: string, { exec, now = Date.now }: Opts): Promise<void> {
  const at = removals.get(name)
  const start = now()
  began.set(name, start)
  const stored = parse(await inSandbox(name, CHECK_SCRIPT, exec))
  if (stored === null || removals.get(name) !== at) return
  try {
    // Archived meanwhile: its folder is not made again
    if (fs.existsSync(dirOf(name))) writeFileAtomic(path.join(dirOf(name), FILE), JSON.stringify({ stored, checked_at: new Date(start).toISOString() }))
  } catch (err) {
    console.warn(`[claude-login] ${name}: the state was not kept: ${(err as NodeJS.ErrnoException).code ?? 'error'}`)
  }
}

/** Checks a running sandbox again, at most once a minute. Never throws. */
export function refreshClaudeLogin(name: string, opts: Opts = {}): Promise<void> {
  const current = running.get(name)
  if (current) return current
  const last = began.get(name)
  if (last !== undefined && (opts.now ?? Date.now)() - last < EVERY_MS) return Promise.resolve()
  const p = check(name, opts).finally(() => { running.delete(name) })
  running.set(name, p)
  return p
}

/** Removes the login from a running sandbox; returns what a new check finds (a Claude that runs can write it again). */
export async function removeClaudeLogin(name: string, opts: Opts = {}): Promise<ClaudeLogin> {
  removed(name)
  const out = await inSandbox(name, REMOVE_SCRIPT, opts.exec)
  removed(name)
  if (out === null) throw new Error('the login could not be removed: try again')
  await check(name, opts)
  return claudeLoginOf(name) ?? { stored: false, checked_at: new Date((opts.now ?? Date.now)()).toISOString() }
}
