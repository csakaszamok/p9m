import type { Handler } from '../ops'

const settings = () => import('../settings')

const setLimits: Handler<'sandbox.setLimits'> = async (_caller, { name, limits }) => {
  const { applyLimits, statusOf } = await settings()
  return applyLimits(name, await statusOf(name), limits)
}
const setSleep: Handler<'sandbox.setSleep'> = async (_caller, { name, changes }) => {
  const { statusOf, updateSleepSettings } = await settings()
  return updateSleepSettings(name, await statusOf(name), changes)
}
const setDiskLimit: Handler<'sandbox.setDiskLimit'> = async (_caller, { name, bytes }) => (await settings()).setDiskLimit(name, bytes)
const setMounts: Handler<'sandbox.setMounts'> = async (_caller, { name, mounts }) => {
  const s = await settings()
  return s.setMounts(name, await s.statusOf(name), mounts)
}

export const settingsOps = {
  'sandbox.setLimits': setLimits, 'sandbox.setSleep': setSleep, 'sandbox.setDiskLimit': setDiskLimit, 'sandbox.setMounts': setMounts,
}
