import fs from 'fs'
import path from 'path'
import vm from 'vm'
import { describe, it, expect } from 'vitest'

const source = fs.readFileSync(path.join(process.cwd(), 'ui', 'terminal.js'), 'utf8')

/** ui/terminal.js on a fake page: type() is what xterm hands over, sent what went to the server */
function run() {
  const sent: string[] = []
  let type!: (data: string) => void
  const el = { dataset: { sandbox: 'p9m-shop' }, addEventListener: () => {} }
  class Terminal { cols = 80; rows = 24; loadAddon() {} open() {} write() {} focus() {} onData(f: (d: string) => void) { type = f } }
  class WebSocket { readyState = 1; send(m: string) { sent.push(m) } }
  vm.runInNewContext(source, {
    document: { body: el, querySelector: () => ({ ...el }) }, location: { protocol: 'https:', host: 'a' }, URLSearchParams, WebSocket, Terminal,
    FitAddon: { FitAddon: class { fit() {} } }, addEventListener: () => {},
  })
  return { sent, type }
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
