import fs from 'node:fs'
import path from 'node:path'
import { writeFileDurable } from './atomicWrite'
import { executorDataDir } from './dataPaths'
import { p9mVersion, REPO } from './version'

/**
 * An upgrade goes one minor version at a time (docs/upgrading.md). The executor records the version that ran last in its
 * own folder, which the web cannot write; docker-compose.yml's one-shots read it before anything is moved
 * (login/requiredOnce.ts), and a server restore reads the one in a backup's manifest. check-host.sh has the same rule.
 */

/** Major and minor; null for what is no version (dev). A pre-release counts as its version */
function minorOf(v: unknown): [number, number] | null {
  const m = typeof v === 'string' ? /^v?(\d{1,6})\.(\d{1,6})(?=[.+-]|$)/.exec(v) : null
  return m && [Number(m[1]), Number(m[2])]
}

/**
 * The version to install first when `to` is more than one minor version newer than `from`; null: goes on. Which minor is
 * a major's last is not known here, so x.y goes to (x+1).0 from any y. Going back is not refused.
 */
export function stepOver(from: unknown, to: unknown): string | null {
  const f = minorOf(from), t = minorOf(to)
  if (!f || !t || f[0] > t[0]) return null
  if (f[0] === t[0]) return t[1] - f[1] > 1 ? `${f[0]}.${f[1] + 1}` : null
  return t[0] === f[0] + 1 && t[1] === 0 ? null : `${f[0] + 1}.0`
}

/** The last version that recorded nothing, neither in data/ nor in a backup */
const UNRECORDED = '0.25'

const newest = (minor: string) => `the newest ${minor} (https://github.com/${REPO}/releases?q=${minor})`
const STEPS = 'an upgrade goes one minor version at a time'
const RULE = `${STEPS} (docs/upgrading.md, https://csakaszamok.github.io/p9m/latest/upgrading/)`
const BACK = 'Nothing in data/ was changed: the version you had can simply be started again, with its own docker-compose.yml'

/** Only "not there" is no: what cannot be looked at is for the one-shot itself to stumble over, with its own words */
function there(p: string): boolean {
  try { return fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined } catch (err) { return (err as NodeJS.ErrnoException).code !== 'ENOTDIR' }
}

const recordIn = (executor: string) => path.join(executor, 'version.json')

/** Why this version does not start on the data here; null: it does. Changes nothing */
export function oldDataRefusal(o: { data?: string; executor?: string; version?: string | null; warn?: (s: string) => void } = {}): string | null {
  const executor = o.executor ?? executorDataDir()
  // The one-shot p9m-executor-data has data/ at LEGACY_DATA_DIR
  const data = o.data ?? process.env.LEGACY_DATA_DIR ?? path.dirname(executor)
  const now = o.version === undefined ? p9mVersion() : o.version
  const warn = o.warn ?? (s => console.warn(s))
  let from: string
  if (there(recordIn(executor))) {
    let recorded: unknown
    try { recorded = (JSON.parse(fs.readFileSync(recordIn(executor), 'utf8')) as { version?: unknown } | null)?.version } catch { /* damaged */ }
    // Data that has a record is from 0.26 or later: a file that broke does not stop a server that works
    if (!minorOf(recorded)) {
      warn(`WARNING: ${recordIn(executor)} cannot be read, so it is not known which version this data is from; Purgatorium goes on, and writes the file anew. If that version is more than one minor version older, stop here: ${RULE}`)
      return null
    }
    from = recorded as string
  } else {
    // Every version's web makes both at its first start, and does not run without them
    if (!['registry-auth.crt', 'registry-notify.secret'].some(f => there(path.join(data, f)))) return null
    // 0.25 makes both folders at every start; 0.24 only had one when an admin's script or the admin made it
    if (!['copies', 'exports'].every(d => there(path.join(executor, d)))) {
      return `data/ is from a Purgatorium before ${UNRECORDED}.0, and ${RULE}. Go up to ${newest(UNRECORDED)} first, let it start, then come back to this one. ${BACK}`
    }
    from = UNRECORDED
  }
  if (!minorOf(now)) {
    warn(`WARNING: this Purgatorium does not know its own version (${now}), so it is not checked whether it may follow ${from}`)
    return null
  }
  const first = stepOver(from, now)
  return first && `data/ is from Purgatorium ${from}, more than one minor version older than this one (${now}), and ${RULE}. Install ${newest(first)} first, let it start, then go on to the next. ${BACK}`
}

/** The executor's, once a start is through: this version ran here last */
export function recordVersion(version = p9mVersion()): void {
  if (minorOf(version)) writeFileDurable(recordIn(executorDataDir()), JSON.stringify({ version }))
}

/**
 * A backup by its manifest's p9m_version: why it is not restored on this server, and what the admin should know if it is. Without
 * an address: a restore's messages are shown with every one taken out (it could be the storage's) */
export function backupStep(madeBy: unknown): { refusal: string | null; note: string | null } {
  const known = minorOf(madeBy) !== null
  const from = known ? madeBy as string : UNRECORDED
  const first = stepOver(from, p9mVersion())
  return {
    refusal: first && `This backup is from Purgatorium ${from}${known ? '' : ' or older'}, more than one minor version older than this one (${p9mVersion()}), and ${STEPS} (docs/upgrading.md). Restore it on a new install of the newest ${first}, then upgrade that`,
    note: known ? null : `Its backup does not say which version made it: ${UNRECORDED} or older. One from before ${UNRECORDED} is not supported here: if something in it does not work, restore it on a new install of the newest ${UNRECORDED}, then upgrade that`,
  }
}
