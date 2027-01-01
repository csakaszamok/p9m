import fs from 'fs'
import path from 'path'
import vm from 'vm'
import { describe, it, expect } from 'vitest'

const source = fs.readFileSync(path.join(process.cwd(), 'ui', 'terminal.js'), 'utf8')

interface Key { type: string; keyCode: number; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean; preventDefault: () => void }

/**
 * ui/terminal.js on a fake page: type() is what xterm hands over, sent what went to the server. press() is a key as xterm
 * asks about it: true when xterm is to send it to the shell. copied is what the page put on the clipboard.
 */
function run({ selected = '', platform = 'Win32', copies = true } = {}) {
  const sent: string[] = [], copied: string[] = []
  let type!: (data: string) => void, onKey: (e: Key) => boolean = () => true
  const el = { dataset: { sandbox: 'p9m-shop' }, addEventListener: () => {} }
  class Terminal { cols = 80; rows = 24; loadAddon() {} open() {} write() {} focus() {} onData(f: (d: string) => void) { type = f }
    attachCustomKeyEventHandler(f: (e: Key) => boolean) { onKey = f } hasSelection() { return selected !== '' } clearSelection() { selected = '' } }
  class WebSocket { readyState = 1; send(m: string) { sent.push(m) } }
  vm.runInNewContext(source, {
    document: {
      body: el, querySelector: () => ({ ...el }),
      // xterm answers the browser's copy with what is selected in it
      execCommand: (c: string) => { if (c === 'copy' && copies) copied.push(selected); return copies },
    }, navigator: { platform }, location: { protocol: 'https:', host: 'a' }, URLSearchParams, WebSocket, Terminal,
    FitAddon: { FitAddon: class { fit() {} } }, addEventListener: () => {},
  })
  let prevented = 0
  const press = (key: Partial<Key>) => onKey({ type: 'keydown', keyCode: 67, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, preventDefault: () => { prevented++ }, ...key })
  return { sent, type, copied, press, selection: () => selected, prevented: () => prevented }
}

describe('what is pasted into a terminal', () => {
  it('goes in messages the server takes (64 KiB), in order and whole, whatever it is made of', () => {
    for (const piece of ['a', 'é', '漢', '\u0001', '😀', 'x😀', '"\\']) {
      const { sent, type } = run(), text = piece.repeat(Math.ceil(300_000 / piece.length))
      type(text)
      expect(Math.max(...sent.map(m => Buffer.byteLength(m))), piece).toBeLessThan(64 * 1024)
      // Each on its own is turned into bytes at the other end: a character cut in two would be lost
      expect(sent.map(m => Buffer.from((JSON.parse(m) as { data: string }).data)).reduce((a, b) => Buffer.concat([a, b])).toString() === text, piece).toBe(true)
    }
  })
  it('a key is one message', () => {
    const { sent, type } = run()
    type('l')
    expect(sent).toEqual(['{"type":"input","data":"l"}'])
  })
})

describe('Ctrl+C in a terminal', () => {
  it('copies what is selected, and the next one interrupts again', () => {
    const t = run({ selected: 'an answer' })
    expect(t.press({ ctrlKey: true })).toBe(false)
    expect(t.copied).toEqual(['an answer'])
    expect(t.press({ ctrlKey: true })).toBe(true)
    expect(t.copied).toHaveLength(1)
  })
  it('interrupts when nothing is selected', () => {
    const t = run()
    expect(t.press({ ctrlKey: true })).toBe(true)
    expect(t.copied).toEqual([])
  })
  it("copies with Shift too, and keeps the browser's own Ctrl+Shift+C away", () => {
    const t = run({ selected: 'an answer' })
    expect(t.press({ ctrlKey: true, shiftKey: true })).toBe(false)
    expect(t.copied).toEqual(['an answer'])
    expect(t.prevented()).toBe(1)
  })
  it('keeps the selection when the browser refused to copy, and interrupts nothing', () => {
    const t = run({ selected: 'an answer', copies: false })
    expect(t.press({ ctrlKey: true })).toBe(false)
    expect(t.selection()).toBe('an answer')
  })
  it('leaves every other key to the terminal', () => {
    const t = run({ selected: 'an answer' })
    for (const key of [{}, { ctrlKey: true, keyCode: 68 }, { ctrlKey: true, altKey: true }, { metaKey: true }, { ctrlKey: true, type: 'keyup' }]) expect(t.press(key), JSON.stringify(key)).toBe(true)
    expect(t.copied).toEqual([])
  })
  it('interrupts on a Mac, where Cmd+C copies', () => {
    const t = run({ selected: 'an answer', platform: 'MacIntel' })
    expect(t.press({ ctrlKey: true })).toBe(true)
    expect(t.copied).toEqual([])
  })
})
