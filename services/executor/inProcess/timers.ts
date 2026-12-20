import type { Handler } from '../ops'

const enforceLock: Handler<'timers.enforceLock'> = async (_caller, { name }) => (await import('../timerOps')).enforceLockOnce(name)
const restartCompanions: Handler<'timers.restartCompanions'> = async (_caller, { name }) => (await import('../timerOps')).restartCompanionsOnce(name)
const keepPrune: Handler<'timers.keepPrune'> = async (_caller, { name }) => (await import('../../sleepPrune')).keepLastPrune(name)

export const timers = { 'timers.enforceLock': enforceLock, 'timers.restartCompanions': restartCompanions, 'timers.keepPrune': keepPrune }
