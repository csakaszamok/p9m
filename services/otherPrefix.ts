import fs from 'node:fs'
import { listSandboxDirs } from './sandboxPaths'

/** Which sandboxes were made with another SANDBOX_PREFIX. The executor asks at its start, and docker-filter for its log:
 * only the file system, nothing that needs a package. */

/** A line of the log that can still be read */
const NAMED = 20

/** The name it was given at its create (instance-name); null in a folder without one */
function givenName(dir: string): string | null {
  try { return fs.readFileSync(`${dir}/instance-name`, 'utf8').trim() || null } catch { return null }
}

/** Their names in one text, or null. A sandbox team-x of the prefix p9m is not one named x of p9m-team. A folder whose name
 * does not end in the one it was given (p9m-shop-old, copied by hand from p9m-shop) is of no other prefix */
export function otherPrefix(prefix: string, dirs: { name: string; dir: string }[] = listSandboxDirs()): string | null {
  const others = dirs.filter(({ name, dir }) => {
    if (!fs.existsSync(`${dir}/docker-compose.yml`)) return false
    const given = givenName(dir)
    return given === null ? !name.startsWith(`${prefix}-`) : name !== `${prefix}-${given}` && name.endsWith(`-${given}`)
  }).map(d => d.name).sort()
  if (!others.length) return null
  return others.slice(0, NAMED).join(', ') + (others.length > NAMED ? ` and ${others.length - NAMED} more` : '')
}

/** For docker-filter's log: with a prefix of its own (one set in an override file for the other services only) it refuses
 * every call for these sandboxes, and the refusal does not say why. It runs on: Traefik and Sablier need it */
export function filterPrefixWarning(env: NodeJS.ProcessEnv = process.env): string | null {
  const prefix = env.SANDBOX_PREFIX || 'p9m'
  const names = otherPrefix(prefix)
  return names === null ? null
    : `WARNING: docker-filter has SANDBOX_PREFIX=${prefix}, and these sandboxes were made with another one: ${names}. Everything Purgatorium asks Docker for them is refused. Set SANDBOX_PREFIX in .env, which docker-compose.yml passes to p9m, p9m-executor and docker-filter alike (not in an override file for some of them), then docker compose up -d`
}
