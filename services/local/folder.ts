/**
 * Which folder of this computer `p9m sbx .` takes, and what Docker calls it. As text only: this runs in a container
 * that does not see the folder, so the launcher gives the real paths (links followed) of the folder, of the home and
 * of the install. The server looks again at what it is given, by its own rules (services/hostMounts.ts and the executor).
 */
import { cleanPath } from '../hostMounts'
import { text } from './texts'

export type Os = 'windows' | 'macos' | 'linux'

/** Folders with keys, in the home */
const KEYS = ['.ssh', '.aws', '.gnupg', '.docker', '.kube']
const DESKTOP_DRIVES = '/run/desktop/mnt/host'

/** Forward slashes, none at the end */
const plain = (os: Os, path: string): string => (os === 'windows' ? path.replace(/\\/g, '/') : path).replace(/(?<=.)\/+$/, '')

/** The folder as the daemon names it: windows C:\a\b → /run/desktop/mnt/host/c/a/b; macOS and Linux: itself */
export function mountSource(os: Os, path: string): string {
  const p = plain(os, path)
  return os === 'windows' ? `${DESKTOP_DRIVES}/${p[0].toLowerCase()}${p.slice(2)}` : p
}

const as = (os: Os, path: string): string => (os === 'windows' ? plain(os, path).toLowerCase() : plain(os, path))
export const sameFolder = (os: Os, a: string, b: string): boolean => as(os, a) === as(os, b)

/** Docker Desktop's names for a whole drive of Windows, or for the folder with all of them */
const isDrives = (source: string): boolean => /^\/(run\/desktop(\/mnt(\/host(\/[a-z])?)?)?|(mnt\/host|host_mnt)(\/[a-z])?|[a-z])$/i.test(source)

/** A path of HOST_MOUNT_ROOTS (a list with commas, each entry without the spaces around it) that comes back as it is, and is no whole drive */
export const isSource = (source: string): boolean =>
  cleanPath(source) === source && source.trim() === source && source !== '/' && !isDrives(source)

/** Windows opens one folder under its short name (ANNA~1) and with a dot or space after its name too: the home would not be known */
const hasShortName = (parts: string[]): boolean => parts.some(part => /~\d/.test(part) || /[. ]$/.test(part))
const isWhole = (os: Os, p: string): boolean => (os === 'windows' ? /^[A-Za-z]:($|\/)/.test(p) : p.startsWith('/'))

/** Whether a folder can be compared with this one, the home or the install: the one way to write it, so that none is taken for another */
export function isComparable(os: Os, path: string): boolean {
  const p = plain(os, path), parts = p.split('/').slice(1)
  return isWhole(os, p) && (p === '/' || !parts.some(part => ['', '.', '..'].includes(part))) && !(os === 'windows' && hasShortName(parts))
}

/** Why this folder is not taken, or null */
export function refusedFolder(os: Os, path: string, o: { home: string; p9m: string }): string | null {
  const windows = os === 'windows', p = plain(os, path)
  if (!isWhole(os, p)) return windows ? text.noDrive(path) : text.noWholePath(path)
  if (windows ? p.length === 2 : /^\/+$/.test(p)) return text.wholeDrive(path)
  const parts = p.split('/').slice(1)
  if (windows && hasShortName(parts)) return text.shortName(path)
  if (parts.includes('..')) return text.dots(path)
  if (/[,$\\\x00-\x1f\x7f]/.test(p)) return text.badName(path)
  if (isDrives(mountSource(os, p))) return text.driveName(path)
  if (!isSource(mountSource(os, p))) return text.badEnd(path)
  for (const name of ['home', 'p9m'] as const) if (!isComparable(os, o[name])) return text.notWhole(name, o[name])
  // macOS opens a folder in any case too, on most disks: here the wrong guess refuses one folder more
  const same = (s: string) => (os === 'linux' ? plain(os, s) : plain(os, s).toLowerCase()).replace(/^\/$/, '')
  const at = same(p), home = same(o.home), p9m = same(o.p9m)
  const holds = (dir: string, x: string) => x.startsWith(`${dir}/`)
  if (at === home) return text.home(path)
  if (at === p9m || holds(p9m, at)) return text.ownFolder(path)
  if (holds(at, home)) return text.holdsHome(path)
  if (holds(at, p9m)) return text.holdsOwnFolder(path)
  if (KEYS.some(k => at === `${home}/${k}` || holds(`${home}/${k}`, at))) return text.keys(path)
  return null
}
