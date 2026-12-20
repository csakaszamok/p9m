import type { Handler } from '../ops'

const ops = async () => (await import('../sandboxOps')).sandboxOps

const start: Handler<'sandbox.start'> = async (_caller, { name, sleep, unlessUnderWay }) =>
  (await ops()).startSandbox(name, { ...(sleep ? { sleep } : {}), ...(unlessUnderWay ? { unlessUnderWay } : {}) })
const stop: Handler<'sandbox.stop'> = async (_caller, { name }) => (await ops()).stopSandbox(name)
const restart: Handler<'sandbox.restart'> = async (_caller, { name }) => (await ops()).restartSandbox(name)
const resume: Handler<'sandbox.resume'> = async (_caller, { name }) => (await ops()).resumeSandbox(name)
const deepSleep: Handler<'sandbox.deepSleep'> = async (_caller, { name }) => (await import('../../deepSleep')).deepSleepNow(name)
const wake: Handler<'sandbox.wake'> = async (_caller, { name }) => (await ops()).wakeSandbox(name)
const wakeEnded: Handler<'sandbox.wakeEnded'> = async (_caller, { name }) => (await ops()).wakeEnded(name)

export const lifecycle = {
  'sandbox.start': start, 'sandbox.stop': stop, 'sandbox.restart': restart, 'sandbox.resume': resume,
  'sandbox.deepSleep': deepSleep, 'sandbox.wake': wake, 'sandbox.wakeEnded': wakeEnded,
}
