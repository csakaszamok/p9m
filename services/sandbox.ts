import { appLinks, frpsDomains } from './appLinks'
import { addAuditDetail } from './audit/context'
import { forgetGateways } from './egress/gateways'
import { executor, systemCaller } from './executor'
import type { CreateArgs, OpIn } from './executor/ops'
import type { Caller, CreateSandboxResult, StartAnswer } from './executor/types'
import { whileFinishing } from './finishingCreates'
import { forgetClock, knowIncarnation, waitForgotten } from './executorEvents'
import { LoginDownError } from './login/client'
import { proofFor, staleProofs } from './login/context'
import { login } from './login/index'
import { createDone, wakeFailed } from './metrics/counters'
import { ownerKeysOf, lookAtKeysAgain, refreshSshKeys, withOwnerKeys, type OwnerKeys } from './sandboxKeys'
import { getSandbox, listSandboxes, listSandboxStates, sandboxMeta, type SandboxInfo } from './sandboxView'
import { openSleepSession, primeRun, withoutProbes } from './sleepSession'
import { createStepTimer } from './stepTimer'
import { waitForTunnels } from './tunnelWait'
import { recordWake } from './wakeTimes'

export type { SandboxInfo }

/** After a start: how long it took. Its session the event worker opens (executorEvents.ts), its route goes after a stop the same way */
function started(name: string, a: StartAnswer): StartAnswer['result'] {
  if (a.result === 'started') recordWake(name, a.from === 'deep_sleep' ? 'deep_sleep' : 'sleep', a.ms)
  return a.result
}

/** It is gone: the event worker forgets what the web knew of it (executorEvents.ts). A delete answers once it has, so
 * that a new one of its name can be made right after it; not in the way for long. */
const forgotten = (name: string, since: number) => waitForgotten(name, since, 5000)

/** p9m-login may be starting again just then: it is back within seconds */
const LIST_AGAIN_MS = [1000, 2000, 4000]

/** A creator token reaches what it made: that list is all it reaches. The sandbox is there either way, so a failure is only logged */
async function onCreatorsList(caller: Caller, name: string): Promise<void> {
  if (!('creator' in caller) || !caller.creator || !caller.tokenId) return
  try {
    try {
      for (let again = 0; ; again++) {
        // The proof held is from before the create, which takes a while: p9m-login started again since takes none of its old ones
        staleProofs()
        try {
          if (!await login().call('tokens.addSandbox', { proof: await proofFor(caller), tokenId: caller.tokenId, sandbox: name })) throw new Error('the login service did not add it')
          break
        } catch (err) {
          if (!(err instanceof LoginDownError) || again >= LIST_AGAIN_MS.length) throw err
        }
        await new Promise(r => setTimeout(r, LIST_AGAIN_MS[again]))
      }
      // Also after a lost answer: it may be on the list
    } finally { staleProofs() }
  } catch (err) { console.error(`[create] ${name}: not on its token's list:`, err instanceof Error ? err.message : err) }
  // From now on in this request too
  if (!caller.creator.includes(name)) caller.creator.push(name)
}

/** The sandboxes, as the web uses them: the executor's operations, with what needs the network around them. */
export const sandboxService = {
  // What the web shows of the sandboxes: sandboxView.ts
  listSandboxes, listSandboxStates, getSandbox, sandboxMeta,

  /** Creates a sandbox, and answers once its addresses do; a request to them meanwhile waits (wake.ts). */
  async createSandbox(caller: Caller, args: Omit<CreateArgs, 'ownerKeys'>): Promise<CreateSandboxResult> {
    const timer = createStepTimer()
    // An unreadable key store stops it before anything is made
    let keys: OwnerKeys
    try { keys = await ownerKeysOf(args.owner) } catch (err) {
      if (err instanceof LoginDownError) throw err
      throw new Error(`SSH key store unreadable: ${err instanceof Error ? err.message : err}`)
    }
    const { expected, tunnel, run, ...made } = await withOwnerKeys(keys, args.owner, sent => {
      // Those it is made with: what is compared below
      keys = sent
      // A restore's: as whoever asked for it, which its job knows; they may have signed out since
      return executor().call(args.restoreJob === undefined ? caller : systemCaller('follow-up'), 'sandbox.create', { ...args, ownerKeys: sent.signed })
    })
    const { name } = made
    knowIncarnation(name, run.incarnation)
    await onCreatorsList(caller, name)
    // A key added or taken away while it was being made
    try {
      if ((await ownerKeysOf(args.owner)).lines.join() !== keys.lines.join()) await refreshSshKeys(caller, name, args.owner)
    } catch (err) {
      lookAtKeysAgain(name)
      console.error(`[ssh-keys] ${name}: its owner's keys may have changed while it was made, and could not be written into it (a removed one is taken out within minutes; for one added, add or remove a key once more):`, err instanceof Error ? err.message : err)
    }
    return whileFinishing(name, async () => {
      timer.lap('made')
      forgetGateways() // its gateway's address is a new one
      let tunnelUrls: string[] = []
      if (tunnel) {
        // Done as soon as frps serves every app the inner compose publishes (not on fixed 3 s polls)
        tunnelUrls = await waitForTunnels(() => frpsDomains(name), expected)
        // What frpc registered, minus ports bound to 127.0.0.1 (private to the sandbox)
        if (tunnelUrls.length) tunnelUrls = (await appLinks(name, {}, tunnelUrls)).map(l => l.url)
        timer.lap('tunnel')
      }
      // Answer once its router is there (the request that opens the Sablier session goes through it): its app links
      // work then, instead of landing on the waiting page. Not there within ~10 s: the session is opened in the background.
      // With no app there is no link to wait for, and its router comes only after frpc's readiness marker has been
      // online for 15 s (socat's health check): the session is opened in the background
      // Its session's prime is its run's, the one its event starts (primeRun): waited for here up to its quick tries
      if (expected.length) await Promise.race([primeRun(name, run), new Promise(resolve => setTimeout(resolve, 12_000).unref())])
      timer.lap('router')
      console.log(`[create] ${name} ready in ${timer.summary()}`)
      // Only a detail of it: never in the way of the answer. As its follow-up: a long create outlives its caller's proof
      await executor().call(systemCaller('follow-up'), 'sandbox.created', { name, ms: timer.totalMs(), incarnation: run.incarnation }).catch(err => console.error(`[create] ${name}: how long it took was not kept:`, err instanceof Error ? err.message : err))
      createDone(timer.totalMs())
      return { ...made, tunnel_urls: tunnelUrls }
    })
  },

  /** A delete: its volumes and config are saved first. The archive's folder, empty when there was nothing to save. */
  async archiveSandbox(caller: Caller, name: string): Promise<string> {
    try {
      const since = forgetClock()
      const { archiveDir, archived } = await withoutProbes(name, () => executor().call(caller, 'sandbox.remove', { name, archive: true }))
      // The request's sandbox.delete event
      if (archived) addAuditDetail({ archived: true })
      await forgotten(name, since)
      return archiveDir
    } catch (err) {
      if ((err as { archived?: unknown } | null)?.archived === true) addAuditDetail({ archived: true })
      throw err
    }
  },

  /** Removes a sandbox without an archive: one made a moment ago for a restore that failed. */
  async discardSandbox(caller: Caller, name: string): Promise<void> {
    const since = forgetClock()
    await executor().call(caller, 'sandbox.remove', { name, archive: false })
    await forgotten(name, since)
  },

  async stopSandbox(caller: Caller, name: string): Promise<void> {
    await withoutProbes(name, () => executor().call(caller, 'sandbox.stop', { name }))
  },

  /**
   * Wakes a sandbox, within its owner's limits (code LIMIT; HeldError, LockedError). `sleep`: one of the owner's running
   * sandboxes to put to sleep first (a swap). `unlessUnderWay`: nothing while another start of it is under way.
   */
  async startSandbox(caller: Caller, name: string, opts: Omit<OpIn<'sandbox.start'>, 'name'> = {}): Promise<StartAnswer['result']> {
    const start = () => executor().call(caller, 'sandbox.start', { name, ...opts }).catch((err: unknown) => { wakeFailed(err); throw err })
    const other = opts.sleep
    if (!other || other === name) return started(name, await start())
    let answer: StartAnswer
    try { answer = await withoutProbes(other, start) } catch (err) {
      // Refused: the other runs on, with its session. Else it was stopped before the start failed
      const s = await executor().call(caller, 'sandbox.state', { name: other }).catch(() => null)
      if (s?.status === 'running') openSleepSession(other)
      throw err
    }
    if (answer.result !== 'started') openSleepSession(other)
    return started(name, answer)
  },

  /** Starts a sandbox that was held, once it no longer is. */
  async resumeSandbox(caller: Caller, name: string): Promise<void> {
    await executor().call(caller, 'sandbox.resume', { name })
  },

  async restartSandbox(caller: Caller, name: string): Promise<void> {
    started(name, await withoutProbes(name, () => executor().call(caller, 'sandbox.restart', { name })))
  },

  /** New Docker certificates. restart: not for one in deep sleep, whose certificates load when it wakes. */
  async rotateDockerKeys(caller: Caller, name: string, restart: boolean): Promise<void> {
    const rotate = () => executor().call(caller, 'dockerKeys.rotate', { name, restart })
    const answer = await (restart ? withoutProbes(name, rotate) : rotate())
    if (answer) started(name, answer)
  },

  /** Its containers go right away, its data stays; also for a running one. */
  async deepSleep(caller: Caller, name: string): Promise<void> {
    await executor().call(caller, 'sandbox.deepSleep', { name })
  },
}
