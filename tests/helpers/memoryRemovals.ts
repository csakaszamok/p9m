/**
 * services/executor/removals for tests whose fs is faked: the same phases and events, kept in memory.
 *   vi.mock('../../services/executor/removals', orig => memoryRemovals(orig))
 */
import type * as Removals from '../../services/executor/removals'

export async function memoryRemovals(orig: () => Promise<unknown>): Promise<typeof Removals> {
  const real = await orig() as typeof Removals
  const { announce } = await import('../../services/executor/events')
  const list: Removals.Removal[] = []
  return {
    ...real,
    pendingRemoval: name => list.find(r => r.name === name) ?? null,
    beginRemoval: (name, incarnation) => {
      const known = list.find(r => r.name === name)
      if (known) return known.deletionId
      const r: Removals.Removal = { deletionId: `d-${name}-${Math.random()}`, name, incarnation, phase: 'deleting', at: new Date().toISOString() }
      list.push(r)
      return r.deletionId
    },
    removalGone: id => {
      const r = list.find(e => e.deletionId === id)
      if (!r || r.phase === 'gone') return
      r.phase = 'gone'
      announce({ kind: 'sandbox.removed', name: r.name, incarnation: r.incarnation, deletionId: r.deletionId })
    },
    pendingGone: () => list.filter(r => r.phase === 'gone'),
    removalFailed: id => { const i = list.findIndex(e => e.deletionId === id && e.phase === 'deleting'); if (i >= 0) list.splice(i, 1) },
    removalDone: id => { const i = list.findIndex(e => e.deletionId === id && e.phase === 'gone'); if (i < 0) return false; list.splice(i, 1); return true },
  }
}
