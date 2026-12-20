import { appLinks, frpsDomains } from './appLinks'
import { addAuditDetail } from './audit/context'
import { forgetGateways } from './egress/gateways'
import { forget as forgetSeen } from './egress/seen'
import { executor } from './executor'
import type { CreateArgs, OpIn } from './executor/ops'
import type { Caller, CreateSandboxResult, StartAnswer } from './executor/types'
import { whileFinishing } from './finishingCreates'
import { lockWatch } from './lockWatch'
import { ownerKeysOf, refreshSshKeys } from './sandboxKeys'
import { getSandbox, listSandboxes, listSandboxStates, suggestName, type SandboxInfo } from './sandboxView'
import { openSleepSession, primeSablierSession, removeDynamicConfig, withoutProbes } from './sleepSession'
import { createStepTimer } from './stepTimer'
import { forgetSandbox } from './tokens'
import { waitForTunnels } from './tunnelWait'
import { forgetWakeTimes, recordWake } from './wakeTimes'

export type { SandboxInfo }

/** After a start: how long it took, and its Sablier session. */
function started(name: string, a: StartAnswer): StartAnswer['result'] {
  if (a.result === 'started') recordWake(name, a.from === 'deep_sleep' ? 'deep_sleep' : 'sleep', a.ms)
  if (a.result !== 'under_way') openSleepSession(name)
  return a.result
}

/** After a stop: its own route goes, and a locked one's containers do (the watch looks). */
function stopped(name: string): void {
  removeDynamicConfig(name)
  void lockWatch.look(name)
}

/** It is gone: what the web knew of it goes too, so that a new one of its name starts with nothing of it. */
function removed(name: string): void {
  removeDynamicConfig(name)
  // After its directory: a note of its gateway's arriving meanwhile would otherwise keep what it saw
  forgetSeen(name)
  forgetWakeTimes(name)
  forgetGateways()
  // A creator token's list lets go of it. An unreadable token file must not turn a done delete into an error
  try { forgetSandbox(name) } catch (err) { console.error('[sandbox] token list not updated:', err instanceof Error ? err.message : err) }
}

/** The sandboxes, as the web uses them: the executor's operations, with what needs the network around them. */
export const sandboxService = {
  // What the web shows of the sandboxes: sandboxView.ts
  suggestName, listSandboxes, listSandboxStates, getSandbox,

  /** Creates a sandbox, and answers once its addresses do; a request to them meanwhile waits (wake.ts). */
  async createSandbox(caller: Caller, args: Omit<CreateArgs, 'ownerKeys'>): Promise<CreateSandboxResult> {
    const timer = createStepTimer()
    // An unreadable key store stops it before anything is made
    let ownerKeys: string[]
    try { ownerKeys = ownerKeysOf(args.owner) } catch (err) {
      throw new Error(`SSH key store unreadable (data/ssh-keys.json): ${err instanceof Error ? err.message : err}`)
    }
    const { expected, tunnel, ...made } = await executor().call(caller, 'sandbox.create', { ...args, ownerKeys })
    const { name } = made
    // A key added or taken away while it was being made
    try {
      if (ownerKeysOf(args.owner).join() !== ownerKeys.join()) await refreshSshKeys(caller, name, args.owner)
    } catch (err) { console.error(`[ssh-keys] ${name}: could not update authorized_keys:`, err instanceof Error ? err.message : err) }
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
      if (!expected.length) openSleepSession(name)
      else if (!await primeSablierSession(name, 40, 250).catch(() => false)) openSleepSession(name)
      timer.lap('router')
      console.log(`[create] ${name} ready in ${timer.summary()}`)
      // Only a detail of it: never in the way of the answer
      await executor().call(caller, 'sandbox.created', { name, ms: timer.totalMs() }).catch(err => console.error(`[create] ${name}: how long it took was not kept:`, err instanceof Error ? err.message : err))
      return { ...made, tunnel_urls: tunnelUrls }
    })
  },

  /** A delete: its volumes and config are saved first. The archive's folder, empty when there was nothing to save. */
  async archiveSandbox(caller: Caller, name: string): Promise<string> {
    try {
      const { archiveDir, archived } = await withoutProbes(name, () => executor().call(caller, 'sandbox.remove', { name, archive: true }))
      // The request's sandbox.delete event
      if (archived) addAuditDetail({ archived: true })
      removed(name)
      return archiveDir
    } catch (err) {
      if ((err as { archived?: unknown } | null)?.archived === true) addAuditDetail({ archived: true })
      throw err
    }
  },

  /** Removes a sandbox without an archive: one made a moment ago for a restore that failed. */
  async discardSandbox(caller: Caller, name: string): Promise<void> {
    await executor().call(caller, 'sandbox.remove', { name, archive: false })
    removed(name)
  },

  async stopSandbox(caller: Caller, name: string): Promise<void> {
    await withoutProbes(name, () => executor().call(caller, 'sandbox.stop', { name }))
    stopped(name)
  },

  /**
   * Wakes a sandbox, within its owner's limits (code LIMIT; HeldError, LockedError). `sleep`: one of the owner's running
   * sandboxes to put to sleep first (a swap). `unlessUnderWay`: nothing while another start of it is under way.
   */
  async startSandbox(caller: Caller, name: string, opts: Omit<OpIn<'sandbox.start'>, 'name'> = {}): Promise<StartAnswer['result']> {
    const start = () => executor().call(caller, 'sandbox.start', { name, ...opts })
    const other = opts.sleep
    if (!other || other === name) return started(name, await start())
    let answer: StartAnswer
    try { answer = await withoutProbes(other, start) } catch (err) {
      // Refused: the other runs on, with its session. Else it was stopped before the start failed
      const s = await executor().call(caller, 'sandbox.state', { name: other }).catch(() => null)
      if (s?.status === 'running') openSleepSession(other)
      else if (s) stopped(other)
      throw err
    }
    if (answer.result === 'started') stopped(other)
    else openSleepSession(other)
    return started(name, answer)
  },

  /** Starts a sandbox that was held, once it no longer is. */
  async resumeSandbox(caller: Caller, name: string): Promise<void> {
    await executor().call(caller, 'sandbox.resume', { name })
    openSleepSession(name)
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
