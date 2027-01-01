import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import packet from 'dns-packet'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-egress-dns-'))
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))
vi.stubEnv('EGRESS_SETTINGS_FILE', path.join(root, 'egress.json'))
vi.stubEnv('EGRESS_SEEN_DIR', path.join(root, 'seen'))
vi.stubEnv('HOST_DOMAIN', 'example.test')
vi.stubEnv('APPS_DOMAIN', '')
vi.stubEnv('UI_HOST', '')
vi.stubEnv('USER_HOST', '')
vi.stubEnv('HUB_HOST', '')
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
const blocked = vi.hoisted(() => ({ noteBlocked: vi.fn(), forgetBlocked: vi.fn() }))
vi.mock('../../../services/egress/audit', () => blocked)

const { answer, ownAddress, udpLimit } = await import('../../../services/egress/dns')
const { writeSettings, BASE_LIST } = await import('../../../services/egress/settings')
const { writeState } = await import('../../../services/executor/egressFiles')
const seen = await import('../../../services/egress/seen')
const ping = await import('../../../services/egress/ping')
const { forgetSandboxDir } = await import('../../../services/sandboxPaths')

const S = 'p9m-a'
const sbx = path.join(root, 'sandboxes', 'admin', S)
const COMPOSE = 'services:\n  egress:\n    networks:\n      egress-net: { ipv4_address: 10.214.1.0 }\nnetworks:\n  default:\n    ipam:\n      config:\n        - subnet: 10.213.0.16/28\n'
const GATEWAY = '10.213.0.19', SOCAT = '10.213.0.20'
const user = (host: string) => ({ host, by: 'alice', role: 'user' as const, at: '2026-12-01T00:00:00.000Z' })

beforeEach(() => {
  fs.rmSync(path.join(root, 'egress.json'), { force: true })
  fs.rmSync(root + '/sandboxes', { recursive: true, force: true })
  fs.rmSync(root + '/seen', { recursive: true, force: true })
  fs.mkdirSync(sbx, { recursive: true })
  fs.writeFileSync(path.join(sbx, 'docker-compose.yml'), COMPOSE)
  forgetSandboxDir()
  seen.forget(S)
  writeState(S, { mode: 'block', baseList: false, gateway: true, entries: [user('allowed.example.com'), user('*.cdn.example.net')] })
})

let nextId = 1
const query = (name: string, type: string = 'A', extra: Partial<packet.Packet> = {}) =>
  packet.encode({ type: 'query', id: nextId++ % 65536, flags: packet.RECURSION_DESIRED, questions: [{ name, type: type as 'A', class: 'IN' }], ...extra })

/** An upstream that answers every question with these records, and counts what it was asked */
function upstream(records: (q: packet.Question) => packet.Answer[] = q => [{ name: q.name, type: 'A', ttl: 60, data: '93.184.216.34' }]) {
  const asked: packet.Packet[] = []
  const resolve = vi.fn(async (q: Buffer) => {
    const p = packet.decode(q)
    asked.push(p)
    return packet.encode({ type: 'response', id: p.id, flags: packet.RECURSION_DESIRED | packet.RECURSION_AVAILABLE, questions: p.questions, answers: records(p.questions![0]) })
  })
  return { resolve, asked }
}

const read = (b: Buffer) => packet.decode(b) as packet.DecodedPacket & { rcode: string }
const rcode = (b: Buffer) => read(b).rcode

describe('answer', () => {
  it('a refused name: REFUSED, the upstream not asked, the name noted', async () => {
    const up = upstream()
    const q = query('secret-data.evil.example.org')
    const out = await answer(S, q, up.resolve)
    expect(rcode(out)).toBe('REFUSED')
    expect(read(out).id).toBe(packet.decode(q).id)
    expect(up.resolve).not.toHaveBeenCalled()
    expect(seen.waitingOf(S).map(w => w.host)).toContain('secret-data.evil.example.org')
  })
  it('a refused name and a never name are each noted as blocked, for the audit log; a never name waits for nobody', async () => {
    writeSettings({ base: [...BASE_LIST], never: ['*.never.example.org'], newMode: 'block', ownersMayMonitor: true })
    blocked.noteBlocked.mockClear()
    await answer(S, query('x.never.example.org'), upstream().resolve)
    await answer(S, query('refused.example.org'), upstream().resolve)
    await answer(S, query('4.3.2.1.in-addr.arpa', 'PTR'), upstream().resolve)
    expect(blocked.noteBlocked.mock.calls).toEqual([[S, { host: 'x.never.example.org' }, 'never'], [S, { host: 'refused.example.org' }, 'not-allowed']])
    expect(seen.waitingOf(S).map(w => w.host)).not.toContain('x.never.example.org')
  })
  it('a name that cannot be anyone\'s outside is refused and noted for the audit log, but waits for nobody', async () => {
    // The inner Docker passes on what it does not know itself: a container on one of its networks that is not running
    const inner = ['traefik.sablier-net', 'db.shop_default', 'web.net1', 'does-not-exist.invalid', 'app.localhost']
    blocked.noteBlocked.mockClear()
    const up = upstream()
    for (const n of inner) expect(rcode(await answer(S, query(n), up.resolve)), n).toBe('REFUSED')
    expect(up.resolve).not.toHaveBeenCalled()
    expect(seen.waitingOf(S)).toEqual([])
    expect(blocked.noteBlocked.mock.calls.map(c => c[1])).toEqual(inner.map(host => ({ host })))
  })
  it('apt\'s question before the real one (_http._tcp.NAME) waits for nobody; the name itself does', async () => {
    for (const n of ['_http._tcp.archive.example.org', '_https._tcp.archive.example.org', 'archive.example.org']) await answer(S, query(n), upstream().resolve)
    expect(seen.waitingOf(S).map(w => w.host)).toEqual(['archive.example.org'])
  })
  it('a name that may be a company\'s own, an international one and another service\'s wait as ever', async () => {
    const real = ['git.company.local', 'nexus.internal', 'wiki.corp', 'my-host.example.org', 'x1.example.org', 'shop.xn--p1ai', '_mongodb._tcp.db.example.org']
    for (const n of real) await answer(S, query(n), upstream().resolve)
    expect(seen.waitingOf(S).map(w => w.host).sort()).toEqual([...real].sort())
  })
  it('such a name waits when it was asked for, and resolves when it is allowed by hand', async () => {
    expect(seen.ask(S, { host: 'git.my-company' }, 'our own server', 'inside')).toBe('asked')
    expect(seen.waitingOf(S).map(w => w.host)).toEqual(['git.my-company'])
    writeState(S, { mode: 'block', baseList: false, gateway: true, entries: [user('git.my-company')] })
    expect(rcode(await answer(S, query('git.my-company'), upstream().resolve))).toBe('NOERROR')
  })
  it('an allowed name: the answer passed on, its A records remembered', async () => {
    const up = upstream()
    const q = query('Allowed.Example.com')
    const out = await answer(S, q, up.resolve)
    const p = read(out)
    expect(p.rcode).toBe('NOERROR')
    expect(p.id).toBe(packet.decode(q).id)
    expect(p.answers).toEqual([expect.objectContaining({ type: 'A', data: '93.184.216.34' })])
    expect(seen.namesFor(S, '93.184.216.34')).toEqual(['allowed.example.com'])
  })
  it('a name an admin allowed ping to: resolved in block mode, its addresses given to the gateway after the answer', async () => {
    writeState(S, { mode: 'block', baseList: false, gateway: true, entries: [{ host: 'prog.hu', ping: true, by: 'root', role: 'admin', at: '2026-12-01T00:00:00.000Z' }] })
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const sets: unknown[] = []
    // The gateway slow to answer: the DNS answer does not wait for it
    ping._setPingForTests({ set: async (_n, set) => { sets.push(set); await gate }, now: () => Date.now() })
    const out = await answer(S, query('prog.hu'), upstream(q => [{ name: q.name, type: 'A', ttl: 60, data: '94.199.48.135' }]).resolve)
    expect(rcode(out)).toBe('NOERROR')
    release()
    await new Promise(r => setTimeout(r, 20))
    expect(sets).toEqual([{ add: [{ ip: '94.199.48.135', timeoutS: 3600 }] }])
    ping._setPingForTests()
  })
  it('a name only an admin\'s ping entry names: its A records only; any other type an empty answer, not asked upstream', async () => {
    writeState(S, { mode: 'block', baseList: false, gateway: true, entries: [{ host: '*.prog.hu', ping: true, by: 'root', role: 'admin', at: '2026-12-01T00:00:00.000Z' }] })
    ping._setPingForTests({ set: async () => {}, now: () => Date.now() })
    const up = upstream(q => q.type === 'A' ? [{ name: q.name, type: 'A', ttl: 60, data: '94.199.48.135' }] : [{ name: q.name, type: 'TXT', ttl: 60, data: 'x' }])
    expect(read(await answer(S, query('www.prog.hu'), up.resolve)).answers).toEqual([expect.objectContaining({ type: 'A', data: '94.199.48.135' })])
    for (const type of ['TXT', 'MX', 'CNAME', 'NS', 'SRV', 'PTR', 'ANY', 'NULL']) {
      const out = read(await answer(S, query('data.prog.hu', type), up.resolve))
      expect([out.rcode, out.answers], type).toEqual(['NOERROR', []])
    }
    expect(up.asked.map(a => a.questions![0].type)).toEqual(['A'])
    // Resolved for ping, not waiting: nothing was refused
    expect(seen.waitingOf(S).map(w => w.host)).not.toContain('www.prog.hu')
    ping._setPingForTests()
  })
  it('a ping-only name: an answer of its own, only the chain\'s A records under the asked name; no CNAME, no A off the chain, no other section', async () => {
    writeState(S, { mode: 'block', baseList: false, gateway: true, entries: [{ host: 'prog.hu', ping: true, by: 'root', role: 'admin', at: '2026-12-01T00:00:00.000Z' }] })
    ping._setPingForTests({ set: async () => {}, now: () => Date.now() })
    const evil = 'secret-data-0123456789.evil.example'
    const resolve = vi.fn(async (b: Buffer) => {
      const p = packet.decode(b)
      return packet.encode({
        type: 'response', id: p.id, flags: packet.RECURSION_DESIRED | packet.RECURSION_AVAILABLE, questions: p.questions,
        answers: [
          { name: 'prog.hu', type: 'CNAME', ttl: 60, data: `cdn.${evil}` },
          { name: `cdn.${evil}`, type: 'A', ttl: 30, data: '94.199.48.135' },
          { name: 'off-chain.example', type: 'A', ttl: 60, data: '5.6.7.8' },
          { name: `x.${evil}`, type: 'TXT', ttl: 60, data: 'leak' },
        ],
        authorities: [{ name: evil, type: 'NS', ttl: 60, data: `ns.${evil}` }],
        additionals: [{ name: `ns.${evil}`, type: 'A', ttl: 60, data: '9.9.9.9' }],
      })
    })
    const q = query('Prog.HU')
    const out = await answer(S, q, resolve)
    const r = read(out)
    expect(r.rcode).toBe('NOERROR')
    expect(r.id).toBe(packet.decode(q).id)
    expect(r.questions).toEqual([{ name: 'Prog.HU', type: 'A', class: 'IN' }])
    expect(r.answers).toEqual([expect.objectContaining({ name: 'Prog.HU', type: 'A', ttl: 30, data: '94.199.48.135' })])
    expect(r.authorities ?? []).toEqual([])
    expect(r.additionals ?? []).toEqual([])
    expect(out.includes(Buffer.from('evil'))).toBe(false)
    expect(out.includes(Buffer.from('off-chain'))).toBe(false)
    ping._setPingForTests()
  })
  it('a refused lookup still waits after an admin allows ping to the name: its connections are not allowed', async () => {
    await answer(S, query('prog.hu'), upstream().resolve)
    expect(seen.waitingOf(S).map(w => w.host)).toContain('prog.hu')
    writeState(S, { mode: 'block', baseList: false, gateway: true, entries: [{ host: 'prog.hu', ping: true, by: 'root', role: 'admin', at: '2026-12-01T00:00:00.000Z' }] })
    seen.dropAllowed(S)
    expect(seen.waitingOf(S).map(w => w.host)).toContain('prog.hu')
  })
  it('only what the sandbox asked goes out: a fresh id, one question, nothing else of its packet', async () => {
    const up = upstream()
    const q = query('allowed.example.com', 'A', { additionals: [{ type: 'OPT', name: '.', udpPayloadSize: 4096, options: [{ code: 65001, data: Buffer.from('smuggled') }] } as unknown as packet.Answer] })
    await answer(S, q, up.resolve)
    expect(up.asked).toHaveLength(1)
    expect(up.asked[0].questions).toEqual([{ name: 'allowed.example.com', type: 'A', class: 'IN' }])
    expect(up.asked[0].additionals ?? []).toEqual([])
    expect(up.asked[0].id).not.toBe(packet.decode(q).id)
  })
  it('a CNAME chain is remembered as the name asked; A records for other names are not', async () => {
    const up = upstream(q => [
      { name: q.name, type: 'CNAME', ttl: 60, data: 'edge.cdn.example.net' },
      { name: 'edge.cdn.example.net', type: 'CNAME', ttl: 60, data: 'e1.cdn.example.net' },
      { name: 'e1.cdn.example.net', type: 'A', ttl: 60, data: '1.2.3.4' },
      { name: 'github.com', type: 'A', ttl: 60, data: '5.6.7.8' },
    ])
    const out = await answer(S, query('allowed.example.com'), up.resolve)
    expect(read(out).answers).toHaveLength(4)
    expect(seen.namesFor(S, '1.2.3.4')).toEqual(['allowed.example.com'])
    expect(seen.namesFor(S, '5.6.7.8')).toEqual([])
  })
  it('an answer for another question, or another id: SERVFAIL, nothing remembered', async () => {
    const other = vi.fn(async (q: Buffer) => {
      const p = packet.decode(q)
      return packet.encode({ type: 'response', id: p.id, questions: [{ name: 'github.com', type: 'A', class: 'IN' }], answers: [{ name: 'github.com', type: 'A', data: '5.6.7.8' }] })
    })
    expect(rcode(await answer(S, query('allowed.example.com'), other))).toBe('SERVFAIL')
    const wrongId = vi.fn(async (q: Buffer) => {
      const p = packet.decode(q)
      return packet.encode({ type: 'response', id: (p.id! + 1) % 65536, questions: p.questions, answers: [{ name: 'allowed.example.com', type: 'A', data: '5.6.7.8' }] })
    })
    expect(rcode(await answer(S, query('allowed.example.com'), wrongId))).toBe('SERVFAIL')
    expect(seen.namesFor(S, '5.6.7.8')).toEqual([])
  })
  it('the upstream fails: SERVFAIL', async () => {
    expect(rcode(await answer(S, query('allowed.example.com'), async () => { throw new Error('timeout') }))).toBe('SERVFAIL')
    expect(rcode(await answer(S, query('allowed.example.com'), async () => Buffer.from('junk')))).toBe('SERVFAIL')
  })
  it('AAAA, HTTPS and SVCB: an empty NOERROR, the upstream not asked', async () => {
    const up = upstream()
    for (const type of ['AAAA', 65, 64]) {
      const q = typeof type === 'string' ? query('allowed.example.com', type) : rawQuery('allowed.example.com', type)
      const p = read(await answer(S, q, up.resolve))
      expect(p.rcode, String(type)).toBe('NOERROR')
      expect(p.answers, String(type)).toEqual([])
    }
    expect(up.resolve).not.toHaveBeenCalled()
  })
  it('ANY and other types: only for an allowed name', async () => {
    const up = upstream(() => [])
    for (const type of ['ANY', 'TXT', 'MX']) {
      expect(rcode(await answer(S, query('allowed.example.com', type), up.resolve)), type).toBe('NOERROR')
      expect(rcode(await answer(S, query('data.evil.example.org', type), up.resolve)), type).toBe('REFUSED')
    }
    expect(up.resolve).toHaveBeenCalledTimes(3)
  })
  it("this server's own names: the sandbox's socat, also when on no list", async () => {
    const up = upstream()
    for (const name of ['registry.example.test', 'p9m.example.test', 'sbx.example.test', 'hub.example.test']) {
      const p = read(await answer(S, query(name), up.resolve))
      expect(p.rcode, name).toBe('NOERROR')
      expect(p.answers, name).toEqual([expect.objectContaining({ name, type: 'A', data: SOCAT })])
    }
    expect(read(await answer(S, query('registry.example.test', 'AAAA'), up.resolve)).answers).toEqual([])
    expect(up.resolve).not.toHaveBeenCalled()
  })
  it.each(['egress.p9m', 'keys.p9m'])('%s: the gateway', async name => {
    const p = read(await answer(S, query(name), upstream().resolve))
    expect(p.answers).toEqual([expect.objectContaining({ type: 'A', data: GATEWAY })])
  })
  it('a reverse lookup of a private address: REFUSED, also in monitor mode', async () => {
    writeState(S, { mode: 'monitor', baseList: false, gateway: true, entries: [] })
    const up = upstream(() => [])
    for (const name of ['1.0.168.192.in-addr.arpa', '2.0.214.10.in-addr.arpa', '10.in-addr.arpa', '1.0.0.127.in-addr.arpa', 'b.a.9.8.7.6.5.0.4.0.0.0.3.0.0.0.2.0.0.0.1.0.0.0.0.0.0.0.1.2.3.4.ip6.arpa']) {
      expect(rcode(await answer(S, query(name, 'PTR'), up.resolve)), name).toBe('REFUSED')
    }
    expect(up.resolve).not.toHaveBeenCalled()
    expect(rcode(await answer(S, query('34.216.184.93.in-addr.arpa', 'PTR'), up.resolve))).toBe('NOERROR')
  })
  it('a broken packet: no answer, no throw', async () => {
    const up = upstream()
    for (const bad of [Buffer.alloc(0), Buffer.from('hello'), Buffer.alloc(12, 0xff), query('allowed.example.com').subarray(0, 20)]) {
      await expect(answer(S, bad, up.resolve)).resolves.toHaveLength(0)
    }
    // an answer is not a question
    const response = packet.encode({ type: 'response', id: 1, questions: [{ name: 'allowed.example.com', type: 'A', class: 'IN' }] })
    expect(await answer(S, response, up.resolve)).toHaveLength(0)
    expect(up.resolve).not.toHaveBeenCalled()
  })
  it('limits: a packet over 512 bytes gets no answer; two questions, another class or a bad name: REFUSED', async () => {
    const up = upstream()
    const big = Buffer.concat([query('allowed.example.com'), Buffer.alloc(600)])
    expect(await answer(S, big, up.resolve)).toHaveLength(0)
    const two = packet.encode({ type: 'query', id: 7, questions: [{ name: 'allowed.example.com', type: 'A', class: 'IN' }, { name: 'allowed.example.com', type: 'A', class: 'IN' }] })
    expect(rcode(await answer(S, two, up.resolve))).toBe('REFUSED')
    const chaos = packet.encode({ type: 'query', id: 8, questions: [{ name: 'allowed.example.com', type: 'TXT', class: 'CH' }] })
    expect(rcode(await answer(S, chaos, up.resolve))).toBe('REFUSED')
    expect(rcode(await answer(S, query('a b.example.com'), up.resolve))).toBe('REFUSED')
    expect(up.resolve).not.toHaveBeenCalled()
  })
  it('the upstream gets the name normalised', async () => {
    const up = upstream()
    const out = await answer(S, query('ALLOWED.Example.COM.'), up.resolve)
    expect(read(out).rcode).toBe('NOERROR')
    expect(up.asked[0].questions![0].name).toBe('allowed.example.com')
  })
  it('the sandbox gets its own question back, letter case and all (0x20), the upstream the normalised name', async () => {
    const up = upstream()
    const p = read(await answer(S, query('AlLoWeD.eXaMpLe.CoM'), up.resolve))
    expect(p.questions![0].name).toBe('AlLoWeD.eXaMpLe.CoM')
    expect(p.answers).toEqual([expect.objectContaining({ type: 'A', data: '93.184.216.34' })])
    expect(up.asked[0].questions![0].name).toBe('allowed.example.com')
  })
  it('an international name: its own question back, the upstream the punycode', async () => {
    writeState(S, { mode: 'block', baseList: false, gateway: true, entries: [user('xn--bcher-kva.example')] })
    const up = upstream()
    const p = read(await answer(S, query('Bücher.example'), up.resolve))
    expect(p.rcode).toBe('NOERROR')
    expect(p.questions![0].name).toBe('Bücher.example')
    expect(p.answers).toEqual([expect.objectContaining({ type: 'A', data: '93.184.216.34' })])
    expect(up.asked[0].questions![0].name).toBe('xn--bcher-kva.example')
  })
  it('an international name as long on the wire as its punycode, but split otherwise: an answer that reads whole', async () => {
    // 中中中中中中.üa.example and xn--fiqaaaaa.xn--a-dha.example both take 32 bytes, in labels of 18+3 and 12+9
    const puny = 'xn--fiqaaaaa.xn--a-dha.example'
    writeState(S, { mode: 'block', baseList: false, gateway: true, entries: [user(puny)] })
    // A real resolver compresses: the CNAME's target and the A record's name point into the question's name,
    // at 'xn--a-dha.example' (offset 25), which in the sandbox's split falls inside its first label
    const resolve = vi.fn(async (q: Buffer) => {
      const p = packet.decode(q)
      const head = packet.encode({ type: 'response', id: p.id, flags: packet.RECURSION_DESIRED | packet.RECURSION_AVAILABLE, questions: p.questions })
      head.writeUInt16BE(2, 6)
      const cname = Buffer.from([0xc0, 12, 0, 5, 0, 1, 0, 0, 0, 60, 0, 2, 0xc0, 25])
      const a = Buffer.from([0xc0, 25, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 93, 184, 216, 34])
      return Buffer.concat([head, cname, a])
    })
    const p = read(await answer(S, query('中中中中中中.üa.example'), resolve))
    expect(p.rcode).toBe('NOERROR')
    expect(p.questions![0].name).toBe('中中中中中中.üa.example')
    expect(p.answers).toEqual([
      expect.objectContaining({ type: 'CNAME', data: 'xn--a-dha.example' }),
      expect.objectContaining({ name: 'xn--a-dha.example', type: 'A', data: '93.184.216.34' }),
    ])
  })
  it("a single label (Purgatorium's neighbours on Docker's resolver): REFUSED, never asked, also in monitor mode", async () => {
    writeState(S, { mode: 'monitor', baseList: false, gateway: true, entries: [] })
    const up = upstream()
    for (const name of ['docker-filter', 'traefik', 'p9m', 'localhost']) expect(rcode(await answer(S, query(name), up.resolve)), name).toBe('REFUSED')
    expect(up.resolve).not.toHaveBeenCalled()
  })
  // M3: answered as a name that is not there, so that a sandbox cannot tell a container or sandbox name on
  // Purgatorium's networks (which resolves into them) from one that does not exist
  it('an upstream answer with an address on the never ranges: as a name that does not exist, byte for byte; nothing remembered', async () => {
    writeState(S, { mode: 'monitor', baseList: false, gateway: true, entries: [] })
    const nx = vi.fn(async (q: Buffer) => {
      const p = packet.decode(q)
      return packet.encode({ type: 'response', id: p.id, flags: packet.RECURSION_DESIRED | packet.RECURSION_AVAILABLE | 3, questions: p.questions,
        authorities: [{ name: 'org', type: 'SOA', ttl: 900, data: { mname: 'a0.org', rname: 'noc.org', serial: 1, refresh: 1, retry: 1, expire: 1, minimum: 1 } }] })
    })
    const q = query('gone.example.org')
    const none = await answer(S, q, nx)
    expect(rcode(none)).toBe('NXDOMAIN')
    for (const bad of ['10.214.0.5', '10.213.0.17', '169.254.169.254']) {
      const up = upstream(q => [{ name: q.name, type: 'A', ttl: 60, data: '203.0.113.77' }, { name: q.name, type: 'A', ttl: 60, data: bad }])
      const out = await answer(S, q, up.resolve)
      expect(rcode(out), bad).toBe('NXDOMAIN')
      expect(out.equals(none), bad).toBe(true)
    }
    expect(seen.namesFor(S, '203.0.113.77')).toEqual([])
    // a private address not on the never list passes (an admin may have opened it)
    const up = upstream(q => [{ name: q.name, type: 'A', ttl: 60, data: '198.18.0.5' }])
    expect(rcode(await answer(S, query('lab.example.org'), up.resolve))).toBe('NOERROR')
    expect(seen.namesFor(S, '198.18.0.5')).toEqual(['lab.example.org'])
  })
  // M4: a never name reached through a CNAME chain is refused as the never name itself is
  it('a CNAME chain that leads to a never name: REFUSED, noted as never, nothing remembered', async () => {
    writeSettings({ base: [...BASE_LIST], never: ['*.never.example.org'], newMode: 'block', ownersMayMonitor: true })
    writeState(S, { mode: 'monitor', baseList: false, gateway: true, entries: [] })
    blocked.noteBlocked.mockClear()
    const up = upstream(q => [
      { name: q.name, type: 'CNAME', ttl: 60, data: 'hop.cdn.example.net' },
      { name: 'hop.cdn.example.net', type: 'CNAME', ttl: 60, data: 'x.never.example.org' },
      { name: 'x.never.example.org', type: 'A', ttl: 60, data: '203.0.113.88' },
    ])
    expect(rcode(await answer(S, query('alias.example.com'), up.resolve))).toBe('REFUSED')
    expect(seen.namesFor(S, '203.0.113.88')).toEqual([])
    expect(blocked.noteBlocked.mock.calls).toEqual([[S, { host: 'alias.example.com' }, 'never']])
    // A CNAME record outside the asked name's chain does not count
    const other = upstream(q => [
      { name: q.name, type: 'A', ttl: 60, data: '203.0.113.89' },
      { name: 'unrelated.example.com', type: 'CNAME', ttl: 60, data: 'x.never.example.org' },
    ])
    expect(rcode(await answer(S, query('plain.example.com'), other.resolve))).toBe('NOERROR')
  })
  it("an own name wins over a never entry", async () => {
    writeSettings({ base: [...BASE_LIST], never: ['registry.example.test', '*.example.test'], newMode: 'block', ownersMayMonitor: true })
    const p = read(await answer(S, query('registry.example.test'), upstream().resolve))
    expect(p.answers).toEqual([expect.objectContaining({ data: SOCAT })])
  })
  it('a sandbox that is not there: REFUSED', async () => {
    expect(rcode(await answer('p9m-none', query('allowed.example.com'), upstream().resolve))).toBe('REFUSED')
  })
})

/** A query with a numeric type dns-packet has no name for */
function rawQuery(name: string, type: number): Buffer {
  const b = query(name, 'A')
  b.writeUInt16BE(type, b.length - 4)
  return b
}

describe('ownAddress', () => {
  const app = path.join(root, 'sandboxes', 'admin', 'p9m-web')
  beforeEach(() => {
    fs.mkdirSync(app, { recursive: true })
    fs.writeFileSync(path.join(app, 'docker-compose.yml'), 'services: {}\n')
    forgetSandboxDir()
  })
  it('the registry, UI, user and hub hosts', () => {
    for (const h of ['registry.example.test', 'p9m.example.test', 'SBX.example.test.', 'hub.example.test']) expect(ownAddress(h), h).toBe(true)
  })
  it("an existing sandbox's app, Docker and TCP addresses", () => {
    expect(ownAddress('web-app.example.test')).toBe(true)
    expect(ownAddress('web-docker.example.test')).toBe(true)
    expect(ownAddress('gone-app.example.test')).toBe(false)
  })
  it('an app name the admin granted a sandbox; from a short cache', async () => {
    const { writeGrants } = await import('../../../services/appNames')
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.now() + 3600_000)
      expect(ownAddress('shop.example.test')).toBe(false)
      writeGrants('p9m-web', ['shop'])
      // asked a moment ago: the same answer for a few seconds
      expect(ownAddress('shop.example.test')).toBe(false)
      vi.setSystemTime(Date.now() + 10_000)
      expect(ownAddress('shop.example.test')).toBe(true)
    } finally { vi.useRealTimers() }
  })
  it('not www, not the bare domain, not other names', () => {
    for (const h of ['www.example.test', 'example.test', 'github.com', 'registry.example.test.evil.org', '', 'x y']) expect(ownAddress(h), h).toBe(false)
  })
})

describe('udpLimit', () => {
  it('512 without EDNS; what EDNS advertises, between 512 and 1232', () => {
    const edns = (size: number) => packet.encode({ type: 'query', id: 1, questions: [{ name: 'a.example.com', type: 'A', class: 'IN' }],
      additionals: [{ type: 'OPT', name: '.', udpPayloadSize: size, extendedRcode: 0, ednsVersion: 0, flags: 0, flag_do: false, options: [] }] })
    expect(udpLimit(query('a.example.com'))).toBe(512)
    expect(udpLimit(edns(4096))).toBe(1232)
    expect(udpLimit(edns(1000))).toBe(1000)
    expect(udpLimit(edns(100))).toBe(512)
    expect(udpLimit(Buffer.from('junk'))).toBe(512)
  })
})
