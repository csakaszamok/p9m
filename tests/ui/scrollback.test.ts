import fs from 'fs'
import path from 'path'
import vm from 'vm'
import { describe, it, expect } from 'vitest'

const source = fs.readFileSync(path.join(process.cwd(), 'ui', 'scrollback.js'), 'utf8')
const ASK = '\x1b[7701~', SCREEN = '\x1b[7702~'

/** ui/scrollback.js on a fake terminal of 80 x 24, scrolled up by 10 lines */
function run() {
  const typed: string[] = [], put: string[] = [], on: Record<string, (e: object) => void> = {}
  let osc!: (d: string) => boolean, now = 1_000_000, to = -1
  const active = { baseY: 100, viewportY: 90 }, modes = { mouseTrackingMode: 'none' }
  const listen = (where: string) => ({ addEventListener: (t: string, f: (e: object) => void) => { on[`${where} ${t}`] = f } })
  const page = vm.createContext({
    type: (d: string) => typed.push(d), atob, TextDecoder, Uint8Array, Date: { now: () => now },
    term: { cols: 80, rows: 24, modes, buffer: { active }, parser: { registerOscHandler: (_: number, f: (d: string) => boolean) => { osc = f } },
      element: { ...listen('element'), querySelector: () => listen('viewport') },
      write: (d: string, then: () => void) => { put.push(d); active.baseY = 3000; then() }, scrollToLine: (n: number) => { to = n } },
  })
  vm.runInContext(source, page)
  return { typed, put, modes, active, osc: (d: string) => osc(d), came: (n: number) => vm.runInContext(`countOutput('x'.repeat(${n}))`, page), again: () => vm.runInContext('forgetLines()', page),
    wheel: (deltaY = -1) => on['element wheel']({ deltaY }), scroll: () => on['viewport scroll']({}), later: (ms: number) => { now += ms }, to: () => to }
}
const lines = (t: string) => Buffer.from(t).toString('base64')

describe('scrolling back in a terminal that tmux keeps', () => {
  it('after much output the lines are asked for, put above the screen, and the place is kept', () => {
    const t = run()
    t.osc(''); t.came(20_000); t.wheel()
    expect(t.typed).toEqual([ASK])
    t.osc(lines('egy\nkettő\n'))
    expect(t.put[0]).toContain(`\x1b[3Jegy\r\nkettő\x1b[m${'\r\n'.repeat(24)}`)
    expect([t.to(), t.typed]).toEqual([2990, [ASK, SCREEN]])
    t.later(5000); t.wheel()
    expect(t.typed, 'nothing new since').toHaveLength(2)
  })
  it('by the scroll bar too, but not while it is at the end', () => {
    const t = run()
    t.osc(''); t.came(20_000)
    t.active.viewportY = 100; t.scroll()
    expect(t.typed).toEqual([])
    t.active.viewportY = 50; t.scroll()
    expect(t.typed).toEqual([ASK])
  })
  it('asks nothing of a shell that did not say it may, after little output, down the page, or where a program has the mouse', () => {
    const no = run(); no.came(20_000); no.wheel()
    const little = run(); little.osc(''); little.came(1000); little.wheel()
    const down = run(); down.osc(''); down.came(20_000); down.wheel(1)
    const mouse = run(); mouse.osc(''); mouse.came(20_000); mouse.modes.mouseTrackingMode = 'any'; mouse.wheel()
    const other = run(); other.osc(''); other.again(); other.came(20_000); other.wheel()
    expect([no, little, down, mouse, other].flatMap(t => t.typed)).toEqual([])
  })
  it('lines nobody asked for change nothing; broken ones neither, and are asked for again', () => {
    const t = run()
    t.osc(''); t.osc(lines('x'))
    t.came(20_000); t.wheel(); t.wheel()
    expect(t.typed).toEqual([ASK])
    t.osc('not base64 \x1b[3')
    expect(t.put).toEqual([])
    t.later(1500); t.wheel()
    expect(t.typed).toEqual([ASK, ASK])
  })
})
