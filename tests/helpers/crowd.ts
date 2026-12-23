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
export interface Orders { role: 'dockers' | 'web'; what: 'lines' | 'lists' | 'all'; keys: CertBundle; web: string; ports: Record<string, number>; names: string[] }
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
const LIST = JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ Id: i.toString(16).padStart(64, '0'), Names: [`/c${i}`], State: 'running', Ports: [], Labels: {} })))

if (o.role === 'web') {
  startInnerCarrier({ socketPath: o.web, known: () => true, connect: name => net.connect({ host: '127.0.0.1', port: o.ports[name], allowHalfOpen: true }) })
  console.log('READY {}')
} else {
  const ports: Record<string, number> = {}
  for (const name of o.names) {
    let asked = 0
    const d = await fakeDocker(o.keys, (req, res) => {
      const url = req.url!
      if (url.includes('/logs')) {
        res.flushHeaders()
        // Quiet after that; with all else, some that write without end
        return o.what !== 'all' || Number.parseInt(url.split('/')[2].slice(-4), 16) < 90 ? void res.write(NO_END) : flood(res)
      }
      if (url.includes('/exec')) return void res.end('{"Id":"x"}')
      if (url.startsWith('/volumes') || url.includes('all=') || (o.what !== 'lines' && ++asked % 3 === 0)) return drip(res)
      res.end(LIST)
    }, (_req, s) => { s.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n'); s.resume(); flood(s) })
    ports[name] = d.port
  }
  console.log(`READY ${JSON.stringify(ports)}`)
}
