// One start in progress per sandbox, whoever starts it: a web request (wake.ts), Start, Restart and a backup's resume
// (sandbox.ts), a TCP or SSH connection (tcpRoutes.ts), the session watch. Taken synchronously, before the first await,
// so requests arriving together see each other; the others wait for that start (the waiting page, the TCP gateway's
// retries) instead of starting it again, and the audit log names only the first (sandbox.wake).

/** A start's claim; release() once the start has ended, either way. */
export interface StartClaim {
  release(): void
  /** Where the sandbox wakes from, once known (the waiting page says it) */
  setFrom(from: 'asleep' | 'deep_sleep'): void
}

interface Entry { at: number; from?: 'asleep' | 'deep_sleep' }

// A claim lives while its start runs (released when it ends). Nothing else bounds a start that never ends (a docker
// compose that hangs): after this, its claim counts for nothing, so the sandbox can be woken again. Long enough for a
// first start that pulls big images, so that a second start never runs beside it
export const CLAIM_MAX_MS = 60 * 60_000

const claims = new Map<string, Entry>()

function current(name: string): Entry | undefined {
  const e = claims.get(name)
  if (e && Date.now() - e.at > CLAIM_MAX_MS) { claims.delete(name); return undefined }
  return e
}

/** The claim, or null while another start of this sandbox is under way. */
export function claimStart(name: string, from?: 'asleep' | 'deep_sleep'): StartClaim | null {
  if (current(name)) return null
  const entry: Entry = { at: Date.now(), ...(from ? { from } : {}) }
  claims.set(name, entry)
  return {
    release: () => { if (claims.get(name) === entry) claims.delete(name) },
    setFrom: f => { entry.from = f },
  }
}

/** Forgets the claim of a sandbox that was deleted: a new sandbox of the name is not held up by a start of the old. */
export function clearStartClaim(name: string): void {
  claims.delete(name)
}

/** Whether a start of this sandbox is under way. */
export function startInProgress(name: string): boolean {
  return current(name) !== undefined
}

/** Starts that go on although another held the claim when they began (Start, Restart, a backup's resume). That other may
 * end first, a visit that starts nothing at once: then no claim tells of them */
const beside = new Map<string, number>()

/** Notes one, until what it returns is called. */
export function startBeside(name: string): () => void {
  beside.set(name, (beside.get(name) ?? 0) + 1)
  return () => {
    const left = beside.get(name)! - 1
    if (left) beside.set(name, left); else beside.delete(name)
  }
}

/** Whether any start of it is at work, also one without the claim: for what must not stop it meanwhile (pauseSandbox). */
export const anyStartOf = (name: string): boolean => startInProgress(name) || beside.has(name)

/** The sandboxes that are being started or woken now. */
export const startsUnderWay = (): string[] => [...new Set([...claims.keys(), ...beside.keys()])].filter(anyStartOf)

/** Where the start under way wakes it from, when known. */
export function startFrom(name: string): 'asleep' | 'deep_sleep' | undefined {
  return current(name)?.from
}
