import fs from 'fs'
import path from 'path'
import { isAdminOwner } from '../allowlist'
import { writeFileDurable } from '../atomicWrite'
import { within } from '../backup/limit'
import { deletedSandboxes } from '../backup/state'
import { rawNameOf, sandboxName } from '../naming'
import { isRemoving } from '../removing'
import { identityOf } from '../sandboxIdentity'
import { archiveDir, archivedAs, isNobodys, listSandboxDirs, sandboxDir, unsureOwner } from '../sandboxPaths'
import { creatingDone, isCreating, markCreating } from './busy'
import { executorFile } from './data'
import { ExecutorError } from './errors'
import { hasNamespace, namespaces, removeNamespace } from './registryStorage'
import { pendingRemoval } from './removals'
import type { RemovedName } from './types'

/**
 * Whose each sandbox name is, by its raw name (the registry's namespace, the start of every address). It stays that
 * user's after the removal: their images are still in the registry under it. Nobody else makes a sandbox of that name,
 * the admin included, until the admin frees it on purpose (clearName, then forgetName).
 */

/** owner null: somebody's, not known whose, so nobody's to take */
interface Entry { owner: string | null; removedAt?: string }
interface Names { built: string; names: Map<string, Entry> }

/** A registry token lives 5 minutes, and the registry takes it for one more: a push may still come until then */
export const PUSH_MS = 6 * 60_000

const FILE = 'name-owners.json'
const file = () => executorFile(FILE)
let state: Names | null = null
let started = Date.now()

const textOf = (err: unknown) => err instanceof Error ? err.message : String(err)
/** Every admin's sandboxes are the admin's */
const sameOwner = (a: string, b: string) => a === b || (isAdminOwner(a) && isAdminOwner(b))

/** Written first, taken after: a name is never given on the strength of what the file does not have */
function commit(next: Names): void {
  writeFileDurable(file(), `${JSON.stringify({ built: next.built, names: Object.fromEntries([...next.names].sort(([a], [b]) => a < b ? -1 : 1)) }, null, 2)}\n`)
  state = next
}
const withName = (s: Names, raw: string, entry: Entry | null): Names => {
  const names = new Map(s.names)
  if (entry) names.set(raw, entry)
  else names.delete(raw)
  return { ...s, names }
}

/** The sandboxes there are. owner null: its compose file cannot be read (a create cut short) */
function live(): Map<string, string | null> {
  const out = new Map<string, string | null>()
  for (const { name, dir } of listSandboxDirs()) {
    const raw = rawNameOf(name)
    if (!raw) continue
    let owner: string | null = null
    try { owner = identityOf(fs.readFileSync(`${dir}/docker-compose.yml`, 'utf8')).owner } catch { /* not known */ }
    out.set(raw, owner)
  }
  return out
}

/** Who had a removed one. owner null: somebody, not known who; undefined: this record cannot say */
interface Claim { owner: string | null | undefined; at?: string }

/** The removed ones, as far as the archives and the list of deleted sandboxes whose backups are kept say */
function removedClaims(): Map<string, Claim[]> {
  const out = new Map<string, Claim[]>()
  const add = (name: string, claim: Claim) => {
    const raw = rawNameOf(name)
    if (raw) out.set(raw, [...out.get(raw) ?? [], claim])
  }
  // Written before 0.26, an address with $$ may be one of two users'
  const sure = (owner: unknown) => typeof owner === 'string' && owner && !unsureOwner(owner) ? owner : null
  let owners: string[] = []
  try { owners = fs.readdirSync(archiveDir()) } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
  for (const o of owners) {
    let archives: string[] = []
    try { archives = fs.readdirSync(path.join(archiveDir(), o)) } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOTDIR') throw err }
    for (const a of archives) {
      const said = archivedAs(a)
      if (!said) continue
      const { name, at } = said
      try {
        const { owner, leftover } = JSON.parse(fs.readFileSync(path.join(archiveDir(), o, a, 'manifest.json'), 'utf8')) as { owner?: unknown; leftover?: unknown }
        // A half-deleted one's says admin also when its owner was not known
        add(name, { owner: leftover === true && owner === 'admin' ? undefined : sure(owner), at })
      } catch { add(name, { owner: null, at }) }
    }
  }
  for (const d of deletedSandboxes()) add(d.name, { owner: sure(d.owner), at: d.deletedAt })
  return out
}

/** The owner all of them name; null when they do not agree, for the images may be any of theirs */
function agreed(claims: Claim[]): string | null {
  const said = claims.flatMap(c => c.owner === undefined ? [] : [c.owner])
  const [first] = said
  return typeof first === 'string' && said.every(o => o !== null && sameOwner(o, first)) ? first : null
}

/** From what there is: today's sandboxes, and the removed ones as far as is known. Throws when a source cannot be read */
function build(): Names {
  const names = new Map<string, Entry>(), now = new Date().toISOString()
  const removed = removedClaims()
  for (const [raw, claims] of removed) names.set(raw, { owner: agreed(claims), removedAt: claims.map(c => c.at ?? '').sort().at(-1) || now })
  const mixed: string[] = []
  for (const [raw, owner] of live()) {
    if (owner !== null && removed.get(raw)?.some(c => c.owner !== undefined && (c.owner === null || !sameOwner(c.owner, owner)))) mixed.push(raw)
    names.set(raw, { owner })
  }
  if (mixed.length) console.warn(`[names] WARNING: these sandboxes have a name that another user's removed sandbox had before: ${mixed.join(', ')}. Images pushed to the registry before may be that user's (docs/security.md)`)
  return { built: now, names }
}

const isEntry = (v: unknown): v is Entry => {
  const e = v as Entry | null
  return typeof e === 'object' && e !== null && (e.owner === null || (typeof e.owner === 'string' && e.owner !== '')) && (e.removedAt === undefined || !isNaN(Date.parse(e.removedAt)))
}

/** The file; null when there is none. Throws when it is broken */
function read(): Names | null {
  let text: string
  try { text = fs.readFileSync(file(), 'utf8') } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  const v = JSON.parse(text) as { built?: unknown; names?: unknown } | null
  if (typeof v?.built !== 'string' || isNaN(Date.parse(v.built)) || typeof v.names !== 'object' || v.names === null || !Object.values(v.names).every(isEntry)) throw new Error('it is damaged')
  return { built: v.built, names: new Map(Object.entries(v.names as Record<string, Entry>)) }
}

/** What changed while it was not looking: a sandbox put back by hand, a removal cut short */
function settled(s: Names): Names {
  const there = live(), names = new Map(s.names), now = new Date().toISOString()
  for (const [raw, owner] of there) {
    const e = names.get(raw)
    if (e && !e.removedAt && (owner === null || e.owner === owner)) continue
    if (e?.owner && owner && !sameOwner(e.owner, owner)) console.warn(`[names] WARNING: ${raw} is another user's sandbox than before, not made by Purgatorium: its images in the registry may be the earlier one's`)
    names.set(raw, { owner: owner ?? e?.owner ?? null })
  }
  for (const [raw, e] of names) if (!e.removedAt && !there.has(raw)) names.set(raw, { ...e, removedAt: now })
  return { ...s, names }
}

/** The names, read or built again; throws while neither can be done (then no name is known to be free) */
function load(): Names {
  if (state) return state
  let found: Names | null = null
  try { found = read() } catch (err) {
    // Not to be read just now (the disk): it may be whole, so it stays
    if ((err as NodeJS.ErrnoException).code) throw err
    console.error(`[names] data/executor/${FILE} is damaged (${textOf(err)}): it is built again from the sandboxes, their archives and the list of deleted ones. The damaged one is kept as ${FILE}.damaged`)
    fs.renameSync(file(), `${file()}.damaged`)
  }
  if (!found) console.log(`[names] writing down whose each sandbox name is (data/executor/${FILE})`)
  commit(found ? settled(found) : build())
  return state!
}

/** At the executor's start. What fails here is tried again at each create, which is refused until then */
export function startNameOwners(): void {
  state = null
  started = Date.now()
  try { load() } catch (err) { console.error(`[names] WARNING: not known whose the sandbox names are, so no sandbox can be created: ${textOf(err)}`) }
}

function known(): Names {
  try { return load() } catch (err) {
    console.error('[names] not known whose the sandbox names are:', textOf(err))
    throw new ExecutorError(503, "Purgatorium cannot tell now whether this name was somebody else's, so no sandbox is made: the log of p9m-executor says why")
  }
}
function pushedTo(raw: string): boolean {
  try { return hasNamespace(raw) } catch (err) {
    console.error('[names]', textOf(err))
    throw new ExecutorError(503, 'Purgatorium cannot tell now whether there are images under this name, so no sandbox is made: the log of p9m-executor says why')
  }
}

/** Throws (code NAME_OWNED) unless this user may make a sandbox of that name: whoever had it, or anybody if nobody did */
export function refuseOthersName(raw: string, owner: string): void {
  const e = known().names.get(raw)
  if (e ? e.owner !== null && sameOwner(e.owner, owner) : !pushedTo(raw)) return
  throw Object.assign(new ExecutorError(409, "this name belongs to another user's removed sandbox: choose another, or ask the admin to free it"), { code: 'NAME_OWNED' })
}

/** No sandbox of this name was ever anybody's. Throws while that is not known */
export const wasNobodys = (raw: string): boolean => !known().names.has(raw) && !pushedTo(raw)

/** The name is this user's from now on, on the disk before anything of the sandbox is made. The answer undoes it */
export function claimName(raw: string, owner: string): () => void {
  refuseOthersName(raw, owner)
  const before = known().names.get(raw) ?? null
  commit(withName(known(), raw, { owner }))
  return () => { try { commit(withName(known(), raw, before)) } catch (err) { console.error("[names] %s: stays %s's:", raw, owner, textOf(err)) } }
}

/**
 * Its sandbox is gone: from when on no new push token is given for it. owner: whose the sandbox was (null: not known);
 * another than the file says (one put there by hand), and the name is nobody's to take: the images may be of either.
 */
export function nameRemoved(raw: string, owner: string | null): void {
  let next: Names | null = null
  try {
    const s = load(), e = s.names.get(raw)
    const whose = !e ? owner : owner !== null && e.owner !== null && !sameOwner(owner, e.owner) ? null : e.owner
    next = withName(s, raw, { owner: whose, removedAt: new Date().toISOString() })
    commit(next)
  } catch (err) {
    // Not on the disk: remembered here, so that clearName waits for the last push all the same
    if (next) state = next
    console.error('[names] %s: when it was removed is not written down:', raw, textOf(err))
  }
}

/** The names no sandbox has now and that are somebody's */
export function removedNames(): RemovedName[] {
  const s = known(), pushed = new Set(namespaces()), there = new Set(live().keys())
  const free = (raw: string) => !there.has(raw) && !isCreating(sandboxName(raw))
  return [
    ...[...s.names].map(([name, e]) => ({ name, owner: e.owner, ...(e.removedAt ? { removed_at: e.removedAt } : {}), images: pushed.has(name) })),
    ...[...pushed].filter(raw => !s.names.has(raw)).map(name => ({ name, owner: null, images: true })),
  ].filter(n => free(n.name)).sort((a, b) => a.name < b.name ? -1 : 1)
}

/** Whether images are left under a removed sandbox's name that are this owner's: no sandbox has the name, and it is theirs. Never throws */
export function imagesLeft(raw: string, owner: string): boolean {
  try {
    const e = known().names.get(raw), name = sandboxName(raw)
    return !!e?.owner && sameOwner(e.owner, owner) && sandboxDir(name) === null && !isCreating(name) && hasNamespace(raw)
  } catch { return false }
}

/** When the sandbox of this name was removed, as far as is written down. Never throws */
export function removedAt(raw: string): string | undefined {
  try { return known().names.get(raw)?.removedAt } catch { return undefined }
}

const refused = (why: string) => new ExecutorError(409, why)

function assertGone(raw: string): void {
  const s = known(), e = s.names.get(raw), name = sandboxName(raw)
  // A ready one of the pool: nobody is told of it
  if (isNobodys(name)) throw new ExecutorError(404, 'no removed sandbox had this name')
  if (sandboxDir(name) !== null || isRemoving(name) || pendingRemoval(name)) throw refused('there is a sandbox of this name: delete it first')
  if (!e && !hasNamespace(raw)) throw new ExecutorError(404, 'no removed sandbox had this name')
  // One from before the list: as if removed when the list was made, or at this start
  const left = Math.max(Date.parse(e?.removedAt ?? '') || started, Date.parse(s.built)) + PUSH_MS - Date.now()
  if (left > 0) throw refused(`a push begun before the removal may still come: try again in ${Math.ceil(left / 60_000)} min`)
}

/** What a removal cut short left in Docker; tests replace it */
type Leftovers = (name: string) => Promise<boolean>
const inDocker: Leftovers = async name => {
  const [{ listManagedContainers }, { listProjectVolumes }] = await Promise.all([import('../docker'), import('../project')])
  return (await listManagedContainers({ fresh: true, nobodys: true })).some(c => c.name === name) || (await listProjectVolumes(name)).length > 0
}

/**
 * The admin frees a name, first step: its images go. The name stays its owner's until forgetName, so that the web can
 * forget its scan records between the two; either can be done again.
 */
export async function clearName(raw: string, leftovers: Leftovers = inDocker): Promise<void> {
  const name = sandboxName(raw)
  assertGone(raw)
  // Its owner may make it again at any moment: not while its images go
  if (!markCreating(name)) throw refused('a sandbox of this name is being made')
  try {
    // A Docker that does not answer would hold the name, and every later look for old images (imagesKeep.ts)
    if (await within(leftovers(name), 60_000)) throw refused('containers or volumes of its sandbox are left: delete it first')
    await removeNamespace(raw)
  } finally { creatingDone(name) }
}

/** The second: the name is nobody's */
export function forgetName(raw: string): void {
  const s = known(), name = sandboxName(raw)
  if (isCreating(name)) throw refused('a sandbox of this name is being made')
  if (hasNamespace(raw)) throw refused('there are images under this name')
  if (!s.names.has(raw)) return
  assertGone(raw)
  commit(withName(s, raw, null))
}
