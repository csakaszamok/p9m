import type { Handler } from '../ops'

const change: Handler<'egress.change'> = async (caller, { name, change: c }) => (await import('../egress')).changeRules(name, caller, c)

const dropped: Handler<'egress.dropped'> = async (_caller, { name }) => (await import('../../egress/dropped')).droppedOf(name)

const ping: Handler<'egress.ping'> = async (_caller, { name, set }) => (await import('../egress')).setPing(name, set)

const gatewayStarted: Handler<'egress.gatewayStarted'> = async (_caller, { name }) => (await import('../egress')).gatewayStarted(name)

/** What the web's start found. In one process with it the status is known here already: nothing is changed then. */
const ready: Handler<'egress.ready'> = async (_caller, { status }) => {
  const { egressNet, egressStartEnds, egressStatus } = await import('../../egress/gateways')
  if (egressStatus() !== status) egressStartEnds(status === 'active' ? { address: egressNet().purgatorium } : status)
}

const setRanges: Handler<'egress.setRanges'> = async (_caller, ranges) => (await import('../../egress/ranges')).rangesStore.set(ranges)

const applyAll: Handler<'egress.applyAll'> = async () => (await import('../egress')).applyAll()

export const egressOps = {
  'egress.change': change, 'egress.dropped': dropped, 'egress.ping': ping, 'egress.gatewayStarted': gatewayStarted,
  'egress.ready': ready, 'egress.setRanges': setRanges, 'egress.applyAll': applyAll,
}
