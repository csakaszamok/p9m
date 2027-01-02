import fs from 'fs'
import path from 'path'
import vm from 'vm'
import { describe, it, expect } from 'vitest'

const source = fs.readFileSync(path.join(process.cwd(), 'ui', 'speak.js'), 'utf8')
const HU = { voiceURI: 'hu', lang: 'hu-HU', name: 'Szabolcs' }, EN = { voiceURI: 'en', lang: 'en-US', name: 'Zira' }, DE = { voiceURI: 'de', lang: 'de-DE', name: 'Hedda' }

/** ui/speak.js on a fake page whose browser is Hungarian, then English */
function run({ stored = '', all = [DE, EN, HU], speaks = true } = {}) {
  const said: string[] = [], on: Record<string, () => void> = {}, store: Record<string, string> = stored ? { 'p9m.voice': stored } : {}
  let osc!: (d: string) => boolean, now = 1_000_000, quiet = 0, key!: () => void
  const pick = { hidden: true, value: '', options: [] as Array<{ text: string; value: string }>, replaceChildren(...o: Array<{ text: string; value: string }>) { this.options = o }, addEventListener: (t: string, f: () => void) => { on[t] = f } }
  const speechSynthesis = { getVoices: () => all, speak: (u: { text: string; voice: { voiceURI: string } }) => said.push(`${u.voice.voiceURI}: ${u.text}`), cancel: () => { quiet++ }, addEventListener: (t: string, f: () => void) => { on[t] = f } }
  vm.runInNewContext(source, {
    window: speaks ? { speechSynthesis } : {}, document: { querySelector: () => pick }, navigator: { languages: ['hu-HU', 'en'] },
    localStorage: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v } },
    Option: class { constructor(readonly text: string, readonly value: string) {} }, SpeechSynthesisUtterance: class { constructor(readonly text: string) {} },
    term: { focus() {}, onKey: (f: () => void) => { key = f }, parser: { registerOscHandler: (n: number, f: (d: string) => boolean) => { if (n === 777) osc = f } } },
    Date: { now: () => now }, addEventListener: () => {},
  })
  return { said, pick, store, osc: (d: string) => osc(d), choose: (v: string) => { pick.value = v; on.change() }, later: (ms: number) => { now += ms }, key: () => key(), quiet: () => quiet, loaded: () => on.voiceschanged() }
}

describe('a terminal that reads questions aloud', () => {
  it('is silent until a voice is chosen; then speaks with it, and the browser remembers it', () => {
    const t = run()
    t.osc('notify;Claude;Mehet?')
    expect(t.said).toEqual([])
    t.choose('hu')
    t.osc('notify;Claude;Mehet; vagy várjak?')
    expect(t.said).toEqual(['hu: Claude', 'hu: Mehet; vagy várjak?'])
    const next = run({ stored: t.store['p9m.voice'] })
    expect(next.pick.value).toBe('hu')
    next.osc('notify;Claude;Mehet?')
    expect(next.said).toEqual(['hu: Mehet?'])
    next.choose('')
    next.osc('notify;Claude;Mehet?')
    expect(next.said).toHaveLength(1)
  })
  it("lists the voices of the browser's languages first", () => {
    expect(run().pick.options.map(o => o.value)).toEqual(['', 'hu', 'en', 'de'])
  })
  it('has nothing to choose without voices, and shows them once the browser has them', () => {
    expect(run({ speaks: false }).pick.hidden).toBe(true)
    const all: typeof HU[] = [], t = run({ all, stored: 'hu' })
    expect(t.pick.hidden).toBe(true)
    all.push(HU); t.loaded()
    expect([t.pick.hidden, t.pick.value]).toEqual([false, 'hu'])
  })
  it("says a question once: Claude's own notification of it that follows is left out, a later one is not", () => {
    const t = run({ stored: 'en' })
    t.osc('notify;Claude;Which colour?'); t.later(6000); t.osc('notify;Claude;Claude needs your permission')
    expect(t.said).toEqual(['en: Which colour?'])
    t.later(60_000); t.osc('notify;Claude;Claude needs your permission')
    expect(t.said).toHaveLength(2)
  })
  it('stops when a key is pressed, says 400 characters at most, and nothing for another sequence', () => {
    const t = run({ stored: 'en' })
    t.osc(`notify;x;${'a'.repeat(5000)}`)
    expect(t.said[0]).toBe(`en: ${'a'.repeat(400)}`)
    const before = t.quiet(); t.key()
    expect(t.quiet()).toBe(before + 1)
    for (const d of ['', 'notify', 'notify;x;', 'other;x;y']) t.osc(d)
    expect(t.said).toHaveLength(1)
  })
})
