import { describe, it, expect } from 'vitest'
import { createStepTimer } from '../../services/stepTimer'

describe('step timer', () => {
  it('the time of each step since the one before, and the total, in one line', () => {
    let t = 1000
    const timer = createStepTimer(() => t)
    t = 3100; timer.lap('prepare')
    t = 4000; timer.lap('compose up')
    t = 7250; timer.lap('inner stack', '2 tries')
    expect(timer.summary()).toBe('6.3 s: prepare 2.1 s, compose up 0.9 s, inner stack 3.3 s (2 tries)')
  })

  it('the steps alone, as the note of a step they are in', () => {
    let t = 1000
    const timer = createStepTimer(() => t), up = createStepTimer(() => t)
    expect(up.steps()).toBe('')
    t = 2700; up.lap('containers')
    t = 3200; up.lap('starts')
    timer.lap('compose up', up.steps())
    expect(timer.summary()).toBe('2.2 s: compose up 2.2 s (containers 1.7 s, starts 0.5 s)')
  })

  it('the total in ms, up to the last step', () => {
    let t = 1000
    const timer = createStepTimer(() => t)
    t = 3100; timer.lap('prepare')
    t = 43400; timer.lap('router')
    t = 99999
    expect(timer.totalMs()).toBe(42400)
  })
})
