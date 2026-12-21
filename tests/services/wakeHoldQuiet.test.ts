import { describe, expect, it } from 'vitest'
import { cancelSablierPrime, holdQuietEnded, quietForHold, quietHolds, sablierStopDone, sablierStopping } from '../../services/wake'

describe("the web's pause of a held sandbox's probes", () => {
  it('ends only with its own hold: an older hold ending leaves a newer one quiet', async () => {
    await quietForHold('p9m-q1', 'h1')
    await quietForHold('p9m-q1', 'h2')
    holdQuietEnded('p9m-q1', 'h1')
    expect(sablierStopping('p9m-q1')).toBe(true)
    holdQuietEnded('p9m-q1', 'h2')
    expect(sablierStopping('p9m-q1')).toBe(false)
  })
  it("never lifts a stop's own pause, and a stop's end never lifts a hold's", async () => {
    await cancelSablierPrime('p9m-q2')
    await quietForHold('p9m-q2', 'h1')
    holdQuietEnded('p9m-q2', 'h1')
    expect(sablierStopping('p9m-q2')).toBe(true)
    sablierStopDone('p9m-q2')
    expect(sablierStopping('p9m-q2')).toBe(false)
    await quietForHold('p9m-q2', 'h3')
    await cancelSablierPrime('p9m-q2')
    sablierStopDone('p9m-q2')
    expect(sablierStopping('p9m-q2')).toBe(true)
    holdQuietEnded('p9m-q2')
    expect(quietHolds().some(([n]) => n === 'p9m-q2')).toBe(false)
  })
})
