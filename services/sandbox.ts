import { executor } from './executor'
import type { OpIn } from './executor/ops'
import { sandboxOps } from './executor/sandboxOps'
import type { Caller, StartAnswer } from './executor/types'
import { lockWatch } from './lockWatch'
import { getSandbox, listSandboxes, listSandboxStates, suggestName, type SandboxInfo } from './sandboxView'
import { openSleepSession, removeDynamicConfig, withoutProbes } from './sleepSession'
import { recordWake } from './wakeTimes'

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

/** The sandboxes, as the web uses them: the executor's operations, with what needs the network around them. */
export const sandboxService = {
  // What the web shows of the sandboxes: sandboxView.ts
  suggestName, listSandboxes, listSandboxStates, getSandbox,

  // Until create and remove go through the executor too
  createSandbox: ((...args) => sandboxOps.createSandbox(...args)) as typeof sandboxOps.createSandbox,
  archiveSandbox: (name: string): Promise<string> => sandboxOps.archiveSandbox(name),
  discardSandbox: (name: string): Promise<void> => sandboxOps.discardSandbox(name),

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

  /** Its containers go right away, its data stays; also for a running one. */
  async deepSleep(caller: Caller, name: string): Promise<void> {
    await executor().call(caller, 'sandbox.deepSleep', { name })
  },
}
