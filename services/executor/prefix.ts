import fs from 'node:fs'
import { sandboxPrefix } from '../naming'
import { listSandboxDirs } from '../sandboxPaths'
import { realRefuseDeps, type RefuseDeps } from './select'

/** What a sandbox's name may begin with: SANDBOX_NAME's characters */
const PREFIX = /^[a-z0-9][a-z0-9_-]*$/
/** A line of the log that can still be read */
const NAMED = 20

/** Why this server's sandboxes and SANDBOX_PREFIX do not go together, or null */
export function prefixProblem(prefix = sandboxPrefix(), dirs: { name: string; dir: string }[] = listSandboxDirs()): string | null {
  if (!PREFIX.test(prefix)) return `SANDBOX_PREFIX=${prefix} cannot begin a sandbox's name: lower-case letters, digits, _ and - only, a letter or digit first. Correct it in .env, then docker compose up -d`
  const others = dirs.filter(d => !d.name.startsWith(`${prefix}-`) && fs.existsSync(`${d.dir}/docker-compose.yml`)).map(d => d.name).sort()
  if (!others.length) return null
  const names = others.slice(0, NAMED).join(', ') + (others.length > NAMED ? ` and ${others.length - NAMED} more` : '')
  return `SANDBOX_PREFIX is ${prefix}, but these sandboxes were made with another one: ${names}. A sandbox is known by its prefix only, so Purgatorium could neither wake nor delete them. Set SANDBOX_PREFIX in .env to what their names begin with (without the -; p9m when it was never set), then docker compose up -d (docs: Upgrading). Nothing was changed`
}

/**
 * Before any other module of the executor: docker-filter would refuse every call for such a sandbox, and the
 * migrations would try each of them.
 */
export function refuseOtherPrefix(holdMs: number, o: Pick<RefuseDeps, 'log' | 'hold' | 'exit'> = realRefuseDeps, problem = prefixProblem()): void {
  if (!problem) return
  o.log(`FATAL: ${problem}`)
  o.hold(holdMs)
  o.exit(1)
}
