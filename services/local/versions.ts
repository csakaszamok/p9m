/** Which release comes next: one minor version at a time, never back (services/versionStep.ts has the rule) */
import { stepOver } from '../versionStep'
import { text } from './texts'

export const RELEASES_URL = 'https://api.github.com/repos/csakaszamok/p9m/releases'

type Version = [major: number, minor: number, patch: number]

/** A release's version, with a v before it; null: a pre-release, or no version */
export function parseVersion(v: string): Version | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

/** The version that is installed: a pre-release counts as its version, and an image's digest may follow; null: none */
export const installedVersion = (v: string): Version | null => parseVersion(/^v?\d+\.\d+\.\d+(?=$|[-+@])/.exec(v)?.[0] ?? '')

const compareVersions = (a: Version, b: Version): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]

/** The newest patch of from's minor version if that is newer, else of the next one there is */
function newer(from: Version, released: string[]): Version | null {
  const later = released.map(parseVersion).filter((v): v is Version => v !== null && compareVersions(v, from) > 0).sort(compareVersions)
  const first = later.at(0)
  return first ? later.filter(v => v[0] === first[0] && v[1] === first[1]).at(-1)! : null
}

/** The next step from installed: the newest patch of its minor version, else of the next one; null: up to date */
export function nextVersion(installed: string, released: string[]): string | null {
  const from = installedVersion(installed), to = from && newer(from, released)
  return from && to && !stepOver(from.join('.'), to.join('.')) ? to.join('.') : null
}

/** Why there is no step although there are newer releases: a minor version is missing in between. Else null */
export function missingMinor(installed: string, released: string[]): string | null {
  const from = installedVersion(installed), to = from && newer(from, released)
  return from && to && stepOver(from.join('.'), to.join('.')) ? text.missingMinor(from.join('.'), to.join('.')) : null
}

type Release = { tag_name?: unknown; draft?: boolean; prerelease?: boolean }

/** The tags of all releases, from every page. A list that cannot be had is a fault, never an empty one */
export async function releasedVersions(url = RELEASES_URL, timeout = 10_000): Promise<string[]> {
  const tags: string[] = []
  try {
    for (let page: string | undefined = url; page;) {
      // GitHub asks for a User-Agent; it says nothing of who asks
      const res: Response = await fetch(page, { headers: { 'user-agent': 'p9m' }, signal: AbortSignal.timeout(timeout) })
      if (!res.ok) throw new Error(`${new URL(page).host} answered ${res.status}`)
      const list = await res.json() as Release[]
      if (!Array.isArray(list)) throw new Error('the answer is no list')
      for (const r of list) if (!r.draft && !r.prerelease && typeof r.tag_name === 'string') tags.push(r.tag_name)
      const next: string | undefined = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') ?? '')?.[1]
      // A list cut short could read as "up to date"
      if (next && new URL(next).origin !== new URL(url).origin) throw new Error(`the list goes on at ${new URL(next).origin}, which is not asked`)
      page = next
    }
    if (!tags.some(t => parseVersion(t))) throw new Error('the list has no version')
  } catch (err) {
    const e = err as Error & { cause?: Error }
    const why = e.name === 'TimeoutError' ? `${new URL(url).host} did not answer in ${timeout / 1000} s` : e.cause?.message || e.message
    throw new Error(text.noReleases(why))
  }
  return tags
}
