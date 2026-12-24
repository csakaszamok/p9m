import type { Duplex } from 'node:stream'
import type { CertBundle } from '../../services/tls'
import { fakeDocker, type FakeDocker } from './fakeInnerDocker'

export interface FakeExec {
  id: string
  container: string
  /** What `sh -c` was given */
  script: string
  sizes: string[]
  code: number | null
  /** What was typed */
  typed(): string
  bytes: number
  socket?: Duplex
}

/** A sandbox's Docker with shells. talk: what one does with its connection; default: it gives back what is typed */
export async function fakeShells(keys: CertBundle, talk?: (s: Duplex, e: FakeExec) => void): Promise<{ docker: FakeDocker; execs: FakeExec[]; shells(): FakeExec[]; hups(): FakeExec[] }> {
  const execs: FakeExec[] = [], ran = new Set<FakeExec>()
  const docker = await fakeDocker(keys, (req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      const [, kind, id, what] = req.url!.split(/[/?]/)
      const json = (status: number, v: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v)) }
      if (kind === 'containers' && what === 'exec') {
        if (id === 'stopped') return json(409, { message: 'container stopped is not running' })
        const got: Buffer[] = []
        const e: FakeExec = { id: `e${execs.length}`, container: id, script: (JSON.parse(body) as { Cmd: string[] }).Cmd[2], sizes: [], code: 0, bytes: 0, typed: () => Buffer.concat(got).toString() }
        Object.assign(e, { got })
        execs.push(e)
        return json(201, { Id: e.id })
      }
      const e = execs.find(x => x.id === id)
      if (!e) return json(200, [])
      if (what === 'json') return json(200, { ExitCode: e.code, Running: false })
      if (what === 'resize') { e.sizes.push(new URL(req.url!, 'http://x').search); return json(200, {}) }
      ran.add(e) // started without a connection
      res.end()
    })
  }, (req, s, head) => {
    const e = execs.find(x => x.id === req.url!.split('/')[2])!
    e.socket = s
    s.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n')
    // The question's own body comes first
    let skip = Number(req.headers['content-length'] ?? 0)
    const typed = (c: Buffer) => {
      const n = Math.min(skip, c.length)
      skip -= n
      const rest = c.subarray(n)
      if (!rest.length) return
      e.bytes += rest.length
      ;(e as unknown as { got: Buffer[] }).got.push(rest)
      if (!talk) s.write(rest)
    }
    if (head.length) typed(head)
    s.on('data', typed)
    talk?.(s, e)
  })
  return { docker, execs, shells: () => execs.filter(e => e.socket), hups: () => [...ran] }
}
