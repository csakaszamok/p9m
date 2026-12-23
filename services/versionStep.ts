import fs from 'node:fs'
import path from 'node:path'
import { writeFileDurable } from './atomicWrite'
import { executorDataDir } from './dataPaths'
import { p9mVersion, REPO } from './version'
import { WEB_GID } from './webUser'

/**
 * An upgrade goes one minor version at a time (docs/upgrading.md). The executor records the version that ran last in its
 * own folder, which the web cannot write; the one-shot p9m-executor-data reads it before anything is moved
 * (executor/requiredVersion.ts), and refuses a newer version's data: there is no way back. A backup's manifest names one too, for a server restore. check-host.sh has the same rule.
 */

/** Major and minor; null for what is no version (dev). A pre-release counts as its version */
function minorOf(v: unknown): [number, number] | null {
  const m = typeof v === 'string' ? /^v?(\d{1,6})\.(\d{1,6})(?=[.+-]|$)/.exec(v) : null
  return m && [Number(m[1]), Number(m[2])]
}

/** Whether `a` is a newer version than `b`, by all three numbers; false when either is no version */
function newerThan(a: unknown, b: unknown): boolean {
  const numbers = (v: unknown) => minorOf(v) && [...minorOf(v)!, Number(/^v?\d+\.\d+\.(\d{1,6})(?!\d)/.exec(v as string)?.[1] ?? 0)]
  const x = numbers(a), y = numbers(b)
  if (!x || !y) return false
  const i = x.findIndex((n, at) => n !== y[at])
  return i >= 0 && x[i] > y[i]
}

/**
 * The version to install first when `to` is more than one minor version newer than `from`; null: goes on. Which minor is
 * a major's last is not known here, so x.y goes to (x+1).0 from any y. Going back is judgeData's to refuse.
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
const RULE = 'an upgrade goes one minor version at a time (docs/upgrading.md, https://csakaszamok.github.io/p9m/latest/upgrading/)'
const BACK = 'Nothing in data/ was changed: the version you had can simply be started again, with its own docker-compose.yml'

/** Only "not there" is no: what cannot be looked at is for the one-shot itself to stumble over, with its own words */
function there(p: string): boolean {
  try { return fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined } catch (err) { return (err as NodeJS.ErrnoException).code !== 'ENOTDIR' }
}

/**
 * What 0.25 leaves at every start: both folders, and its own folder open to the web's group (0.24 sets 0700). Either will
 * do: an empty folder gets lost when data/ is moved, and some disks keep no modes and owners.
 */
function from25(executor: string): boolean {
  if (['copies', 'exports'].every(d => there(path.join(executor, d)))) return true
  try { const s = fs.statSync(executor); return (s.mode & 0o777) === 0o750 && s.gid === WEB_GID } catch { return false }
}

const recordIn = (executor: string) => path.join(executor, 'version.json')

/** Why this version does not start on the data here (null: it does), and whether nothing ran here yet. Changes nothing */
export function judgeData(o: { data?: string; executor?: string; version?: string | null; warn?: (s: string) => void } = {}): { refusal: string | null; fresh: boolean } {
  const executor = o.executor ?? executorDataDir()
  // The one-shot p9m-executor-data has data/ at LEGACY_DATA_DIR
  const data = o.data ?? process.env.LEGACY_DATA_DIR ?? path.dirname(executor)
  const now = o.version === undefined ? p9mVersion() : o.version
  const warn = o.warn ?? (s => console.warn(s))
  const goesOn = { refusal: null, fresh: false }
  let from: string
  if (there(recordIn(executor))) {
    let recorded: unknown
    try { recorded = (JSON.parse(fs.readFileSync(recordIn(executor), 'utf8')) as { version?: unknown } | null)?.version } catch { /* damaged */ }
    // Data that has a record is from 0.26 or later: a file that broke does not stop a server that works
    if (!minorOf(recorded)) {
      warn(`WARNING: ${recordIn(executor)} cannot be read, so it is not known which version this data is from; Purgatorium goes on, and writes the file anew. If that version is more than one minor version older, stop here: ${RULE}`)
      return goesOn
    }
    from = recorded as string
  } else if (from25(executor)) from = UNRECORDED
  else {
    // The executor's log is there since 0.24; the other two every web before 0.26 made in data/ at its first start
    const since24 = there(path.join(executor, 'audit'))
    if (!since24 && !['registry-auth.crt', 'registry-notify.secret'].some(f => there(path.join(data, f)))) return { refusal: null, fresh: true }
    const way = since24 ? `Install ${newest(UNRECORDED)} first` : `Go through each minor version, up to ${newest(UNRECORDED)}`
    return { refusal: `data/ is from a Purgatorium before ${UNRECORDED}.0, and ${RULE}. ${way}, let it start, then come back to this one. If ${UNRECORDED} did run here, a folder it made is missing (data/executor/copies or exports): mkdir -p data/executor/copies data/executor/exports, then docker compose up -d. ${BACK}`, fresh: false }
  }
  if (!minorOf(now)) {
    warn(`WARNING: this Purgatorium does not know its own version (${now}), so it is not checked whether it may follow ${from}`)
    return goesOn
  }
  if (newerThan(from, now)) return { refusal: `data/ is from Purgatorium ${from}, newer than this one (${now}), and there is no way back to an older version (docs/upgrading.md, https://csakaszamok.github.io/p9m/latest/upgrading/). ${BACK}`, fresh: false }
  const first = stepOver(from, now)
  return first ? { refusal: `data/ is from Purgatorium ${from}, more than one minor version older than this one (${now}), and ${RULE}. Install ${newest(first)} first, let it start, then go on to the next. ${BACK}`, fresh: false } : goesOn
}

/** This version ran here last: the executor's, once a start is through, and a new install's at once */
export function recordVersion(version = p9mVersion()): void {
  if (minorOf(version)) writeFileDurable(recordIn(executorDataDir()), JSON.stringify({ version }))
}

/**
 * What the admin should know of a backup by its manifest's p9m_version; null: nothing. It is restored whatever its age:
 * a sleeping sandbox's only backup may be old, and the sandbox is made new around its data. Without an address: a
 * restore's messages are shown with every one taken out (it could be the storage's).
 */
export function backupNote(madeBy: unknown): string | null {
  const now = p9mVersion()
  if (!minorOf(madeBy)) return `Its backup does not say which version made it: ${UNRECORDED} or older. If something in it does not work, see its version's notes in docs/upgrading.md`
  const first = stepOver(madeBy, now)
  if (first) return `Its backup is from Purgatorium ${madeBy}, more than one minor version older than this one (${now}). If something in it does not work, restore it on a new install of the newest ${first}, then upgrade that (docs/upgrading.md)`
  const [a, b] = [minorOf(madeBy)!, minorOf(now)]
  return b && (a[0] - b[0] || a[1] - b[1]) > 0 ? `Its backup is from a newer Purgatorium, ${madeBy}, than this one (${now}): what that version added may be missing or not work` : null
}
