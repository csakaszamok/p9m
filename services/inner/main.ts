import path from 'node:path'
import { createCarry } from './carry'
import { setDial } from './docker'
import { watchTurns } from './gate'
import { hint, largest, watchMost } from './ledger'
import { tidy } from './memory'
import { startReaderServer } from './server'
import { blame, blamedUntil, forgive, readBlamed, startWatchdog } from './watchdog.mjs'

/**
 * The reader (the p9m-inner container): it asks the sandboxes' own Docker and reads what they say, for the executor. That
 * Docker is wholly in its user's hands, so this process has no right to anything: no Docker socket, no sandbox's
 * folder, no network. It may stand still or end, and nothing else does with it.
 */

/** Its socket for the executor, with blamed.json beside it; and the one for the web */
const OPS = () => process.env.P9M_INNER_SOCKET ?? '/run/p9m-inner-ops/inner.sock'
const CARRY = () => process.env.P9M_INNER_CARRY ?? '/run/p9m-inner-carry/carry.sock'

export async function startReader(): Promise<{ close(): Promise<void> }> {
  const ops = OPS(), file = path.join(path.dirname(ops), 'blamed.json')
  const blamed = readBlamed(file), dog = startWatchdog({ file, tick: () => { tidy(); largest(); dog.sent(hint()) } })
  let turnOf: string | null = null
  watchTurns(name => { turnOf = name; dog.turn(name) })
  watchMost((name, size) => { dog.most(name, size) })
  // An error nobody took is one of this program's; until it is mended the sandbox that brings it on ends the reader again and again
  process.on('uncaughtException', err => {
    console.error(`[inner] ${turnOf ? `in the turn of ${turnOf}: ` : ''}an error nobody took:`, err)
    try { if (turnOf) blame(file, turnOf) } catch { /* said above */ }
    process.exit(1)
  })
  const now = Object.entries(blamed).filter(([, b]) => blamedUntil(b) > Date.now())
  for (const [name, b] of now) console.warn(`[inner] ${name} is not asked until ${new Date(blamedUntil(b)).toISOString()}: the reader had to end because of it (${b.count} in a row)`)
  const carry = createCarry()
  setDial(carry.dial)
  const server = await startReaderServer({
    ops, web: CARRY(), carry, blamed: name => Object.hasOwn(blamed, name) && blamedUntil(blamed[name]) > Date.now(),
    forgive: name => {
      if (!Object.hasOwn(blamed, name)) return
      delete blamed[name]
      try { forgive(file, name) } catch (err) { console.error('[inner] %s: what it was blamed for could not be taken back:', name, err) }
    },
  })
  return { close: async () => { await server.close(); await dog.stop() } }
}

export function runAsProcess(): void {
  void startReader().then(running => {
    for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { void running.close().finally(() => process.exit(0)) })
    console.log(`[inner] listening on ${OPS()}`)
  }, err => {
    console.error('[inner] failed to start:', err instanceof Error ? err.message : err)
    process.exit(1)
  })
}
