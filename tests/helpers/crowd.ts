import fs from 'node:fs'
import type { ServerResponse } from 'node:http'
import net from 'node:net'
import { startInnerCarrier } from '../../services/innerCarrier'
import type { CertBundle } from '../../services/tls'
import { fakeDocker } from './fakeInnerDocker'

/**
 * A process beside the reader's (crowd.test.ts), so that what it costs is not taken from who is measured: "dockers" is
 * the Docker of every hostile sandbox, "web" the carrier. Its orders are in a file: the first argument
 */
export interface Orders { role: 'dockers' | 'web'; what: 'lines' | 'lists' | 'all' | 'json' | 'names' | 'honest'; keys: CertBundle; web: string; ports: Record<string, number>; names: string[]; /** Of these, those that do nothing odd, whatever the others do */ honest?: string[] }
const o = JSON.parse(fs.readFileSync(process.argv.at(-1)!, 'utf8')) as Orders

const frame = (stream: number) => Buffer.from([stream, 0, 0, 0, 0, 0, 0, 1, 0x78])
/** A line of one-byte frames on both of its outputs, as long as one may be, that never ends */
const NO_END = Buffer.concat([1, 2].flatMap(s => Array<Buffer>(16_400).fill(frame(s))))
const LINES = Buffer.from('2026-10-02T09:00:01Z x\n'.repeat(3000))
const flood = (s: NodeJS.WritableStream & { destroyed?: boolean }) => { const more = () => { while (!s.destroyed && s.write(LINES)); }; s.on('drain', more); more() }
const BIG = `[{"Id":"${'x'.repeat(2_000_000)}`
/** Nearly 2 MiB, and then a byte a second */
function drip(res: ServerResponse): void {
  res.write(BIG)
  const t = setInterval(() => { res.write('x') }, 1000)
  res.on('close', () => clearInterval(t))
}
/** As many small objects as fit, each of a shape of its own */
const SHAPES = `[${Array.from({ length: 160_000 }, (_, i) => `{"${i.toString(36).padStart(5, 'z')}":0}`).join(',')}]`.slice(0, 2 * 1024 * 1024)
const TIGHT = `${SHAPES.slice(0, SHAPES.lastIndexOf('}'))}}]`
/** A container of a name as long as an answer may be: two bytes for each character, of one that is not Latin */
const named = (id: number) => JSON.stringify([{ Id: id.toString(16).padStart(64, '0'), Names: [`/${'n'.repeat(2_000_000)}\u0100`], State: 'running' }])
/** What an honest container writes: as many lines as were asked for, then one a second */
function honest(res: ServerResponse, tail: number): void {
  const text = Buffer.from(`2026-10-02T09:00:01.123456789Z ${'an ordinary line of a log '.repeat(4)}\n`), head = Buffer.alloc(8)
  head[0] = 1
  head.writeUInt32BE(text.length, 4)
  const one = Buffer.concat([head, text])
  if (tail) res.write(Buffer.concat(Array<Buffer>(tail).fill(one)))
  const t = setInterval(() => { res.write(one) }, 1000)
  // Nobody closes one before the test is over
  res.on('close', () => { clearInterval(t); console.log('CUT') })
}
const LIST = JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ Id: i.toString(16).padStart(64, '0'), Names: [`/c${i}`], State: 'running', Ports: [], Labels: {} })))

if (o.role === 'web') {
  startInnerCarrier({ socketPath: o.web, known: () => true, connect: name => net.connect({ host: '127.0.0.1', port: o.ports[name], allowHalfOpen: true }) })
  console.log('READY {}')
} else {
  const ports: Record<string, number> = {}
  for (const name of o.names) {
    let asked = 0
    const what = o.honest?.includes(name) ? 'honest' : o.what
    const d = await fakeDocker(o.keys, (req, res) => {
      const url = req.url!
      if (url.includes('/logs')) {
        res.flushHeaders()
        if (what === 'honest') return honest(res, Math.min(1000, Number(/tail=(\d+)/.exec(url)?.[1] ?? 0)))
        if (what === 'names') return
        // Quiet after that; with all else, some that write without end
        return what !== 'all' || Number.parseInt(url.split('/')[2].slice(-4), 16) < 90 ? void res.write(NO_END) : flood(res)
      }
      if (url.includes('/exec')) return void res.end('{"Id":"x"}')
      if (what === 'json') return void res.end(TIGHT)
      if (what === 'names') return void res.end(named(++asked))
      if (what === 'honest') return void res.end(url.startsWith('/volumes') ? '{"Volumes":[]}' : LIST)
      if (url.startsWith('/volumes') || url.includes('all=') || (what !== 'lines' && ++asked % 3 === 0)) return drip(res)
      res.end(LIST)
    }, (_req, s) => { s.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n'); s.resume(); flood(s) })
    ports[name] = d.port
  }
  console.log(`READY ${JSON.stringify(ports)}`)
}
