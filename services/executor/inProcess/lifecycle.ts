import type { Handler } from '../ops'

const ops = async () => (await import('../sandboxOps')).sandboxOps

const start: Handler<'sandbox.start'> = async (caller, { name, sleep, unlessUnderWay }) => {
  // The whole server is being stopped (pause.ts): only a person starts one then. Here and not at each caller, so that a
  // new one of Purgatorium's own cannot forget it
  if (caller.role === 'system' && (await import('../pausedList')).pausing()) return { result: 'under_way' }
  return (await ops()).startSandbox(name, { ...(sleep ? { sleep } : {}), ...(unlessUnderWay ? { unlessUnderWay } : {}) })
}
const stop: Handler<'sandbox.stop'> = async (_caller, { name }) => (await ops()).stopSandbox(name)
const restart: Handler<'sandbox.restart'> = async (_caller, { name }) => (await ops()).restartSandbox(name)
const resume: Handler<'sandbox.resume'> = async (_caller, { name }) => (await ops()).resumeSandbox(name)
const deepSleep: Handler<'sandbox.deepSleep'> = async (_caller, { name, ifDue }) => {
  const { deepSleepIfDue, deepSleepNow } = await import('../takeDown')
  await (ifDue ? deepSleepIfDue(name) : deepSleepNow(name))
}
const wake: Handler<'sandbox.wake'> = async (_caller, { name }) => (await ops()).wakeSandbox(name)
const wakeEnded: Handler<'sandbox.wakeEnded'> = async (_caller, { name }) => (await ops()).wakeEnded(name)

/** The owner's keys are looked at before anything is made: their statement would be too old by the end of a long create */
const create: Handler<'sandbox.create'> = async (_caller, args) => {
  const ownerKeys = (await import('../proof')).proofs().keys(args.ownerKeys, args.owner)
  const made = await (await ops()).createSandbox({ ...args, ownerKeys })
  if (args.restoreJob === undefined) return made
  // A restore's is asked for without a proof (followUp.ts), and nobody is shown its answer: its owner gets these as after any create
  const { ssh_private_key: _key, ...rest } = made
  return { ...rest, client_key: '', registry_password: '' }
}
const created: Handler<'sandbox.created'> = async (_caller, { name, ms }) => (await ops()).noteCreatedIn(name, ms)
const remove: Handler<'sandbox.remove'> = async (_caller, { name, archive }) => {
  if (archive) return (await ops()).archiveSandbox(name)
  await (await ops()).discardSandbox(name)
  return { archiveDir: '', archived: false }
}
const pauseAll: Handler<'sandboxes.pause'> = async () => (await import('../pause')).pauseAll()
const resumePaused: Handler<'sandboxes.resume'> = async () => (await import('../pause')).resumePaused()

export const lifecycle = {
  'sandbox.create': create, 'sandbox.created': created, 'sandbox.remove': remove,
  'sandbox.start': start, 'sandbox.stop': stop, 'sandbox.restart': restart, 'sandbox.resume': resume,
  'sandbox.deepSleep': deepSleep, 'sandbox.wake': wake, 'sandbox.wakeEnded': wakeEnded,
  'sandboxes.pause': pauseAll, 'sandboxes.resume': resumePaused,
}
