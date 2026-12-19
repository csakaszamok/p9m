import { describe, it, expect } from 'vitest'
import { decide, decideName, pingName, carefulRanges, targetAllowed, pingUntil, pingAddressOk, type Policy, type Entry, type Connection } from '../../../services/egress/decide'
import { TARGET_CASES, NOW as CASE_NOW } from './targetCases'
import { inRanges, isAddress } from '../../../services/egress/addresses'

const now = new Date('2026-12-17T12:00:00Z')
const entry = (host: string, over: Partial<Entry> = {}): Entry => ({ host, by: 'u', role: 'user', at: '2026-12-01T00:00:00Z', ...over })
const admin = (host: string, over: Partial<Entry> = {}): Entry => entry(host, { role: 'admin', by: 'root', ...over })
const policy = (over: Partial<Policy> = {}): Policy => ({ mode: 'block', privateOpen: false, entries: [], base: [], never: [], hostRanges: [], ...over })
const conn = (over: Partial<Connection> = {}): Connection => ({ ip: '93.184.216.34', port: 443, names: [], ...over })
const d = (c: Partial<Connection>, p: Partial<Policy> = {}) => decide(conn(c), policy(p), now)

describe('1. never', () => {
  it('refuses a never address and a never range, in monitor mode too', () => {
    for (const mode of ['block', 'monitor'] as const) {
      expect(d({ ip: '8.8.8.8' }, { mode, never: ['8.8.8.8'] })).toEqual({ pass: false, reason: 'never' })
      expect(d({ ip: '8.8.4.4' }, { mode, never: ['8.8.0.0/16'] })).toEqual({ pass: false, reason: 'never' })
    }
  })
  it('refuses a never name by SNI, plain or pattern, in any case, in monitor mode too', () => {
    for (const mode of ['block', 'monitor'] as const) {
      expect(d({ sni: 'Evil.com.' }, { mode, never: ['evil.com'] })).toEqual({ pass: false, reason: 'never' })
      expect(d({ sni: 'a.b.evil.com' }, { mode, never: ['*.evil.com'] })).toEqual({ pass: false, reason: 'never' })
    }
  })
  it('beats an admin entry for the address, a range and the name', () => {
    const p = { never: ['8.8.8.8', 'evil.com'], entries: [admin('8.8.8.8'), admin('8.8.0.0/16'), admin('evil.com')] }
    expect(d({ ip: '8.8.8.8' }, p)).toEqual({ pass: false, reason: 'never' })
    expect(d({ ip: '1.1.1.1', sni: 'evil.com', names: ['evil.com'] }, p)).toEqual({ pass: false, reason: 'never' })
  })
  it('beats private open', () => {
    expect(d({ ip: '169.254.169.254', port: 80 }, { mode: 'monitor', privateOpen: true, never: ['169.254.0.0/16'] })).toEqual({ pass: false, reason: 'never' })
    expect(d({ ip: '10.0.0.5' }, { privateOpen: true, never: ['10.0.0.0/24'] })).toEqual({ pass: false, reason: 'never' })
  })
  it('does not touch what is not on it', () => {
    expect(d({ sni: 'good.com' }, { mode: 'monitor', never: ['evil.com', '8.8.8.8'] })).toEqual({ pass: true })
    expect(d({ sni: 'sub.evil.com' }, { mode: 'monitor', never: ['evil.com'] })).toEqual({ pass: true })
  })
})

describe('2. private addresses', () => {
  it('are refused in monitor mode and in block mode', () => {
    expect(d({ ip: '10.1.2.3' }, { mode: 'monitor' })).toEqual({ pass: false, reason: 'private' })
    expect(d({ ip: '10.1.2.3' })).toEqual({ pass: false, reason: 'private' })
    expect(d({ ip: '127.0.0.1' }, { mode: 'monitor' })).toEqual({ pass: false, reason: 'private' })
  })
  it('count the host ranges as private', () => {
    expect(d({ ip: '203.0.113.7' }, { mode: 'monitor', hostRanges: ['203.0.113.0/24'] })).toEqual({ pass: false, reason: 'private' })
    expect(d({ ip: '203.0.113.7' }, { hostRanges: ['203.0.113.7'], entries: [entry('203.0.113.7')] })).toEqual({ pass: false, reason: 'private' })
    expect(d({ ip: '203.0.113.7' }, { hostRanges: ['203.0.113.7'], entries: [admin('203.0.113.7')] })).toEqual({ pass: true })
  })
  it('pass by an admin entry for the address, a range or a name in names', () => {
    expect(d({ ip: '10.1.2.3' }, { entries: [admin('10.1.2.3')] })).toEqual({ pass: true })
    expect(d({ ip: '10.1.2.3' }, { entries: [admin('10.0.0.0/8')] })).toEqual({ pass: true })
    expect(d({ ip: '10.1.2.3', names: ['intra.corp'] }, { entries: [admin('intra.corp')] })).toEqual({ pass: true })
    expect(d({ ip: '10.1.2.3', names: ['x.intra.corp'] }, { entries: [admin('*.intra.corp')] })).toEqual({ pass: true })
  })
  it('do not pass by a name that is only the SNI, not remembered for the address', () => {
    expect(d({ ip: '10.1.2.3', sni: 'intra.corp' }, { entries: [admin('intra.corp')] })).toEqual({ pass: false, reason: 'private' })
  })
  it('do not pass by an owner entry of any kind', () => {
    expect(d({ ip: '10.1.2.3' }, { entries: [entry('10.1.2.3')] })).toEqual({ pass: false, reason: 'private' })
    expect(d({ ip: '10.1.2.3' }, { entries: [entry('10.0.0.0/8')] })).toEqual({ pass: false, reason: 'private' })
    expect(d({ ip: '10.1.2.3', names: ['intra.corp'] }, { entries: [entry('intra.corp')] })).toEqual({ pass: false, reason: 'private' })
  })
  it('keep the port of the admin entry', () => {
    expect(d({ ip: '10.1.2.3', port: 5432 }, { entries: [admin('10.1.2.3', { port: 5432 })] })).toEqual({ pass: true })
    expect(d({ ip: '10.1.2.3', port: 5433 }, { entries: [admin('10.1.2.3', { port: 5432 })] })).toEqual({ pass: false, reason: 'private' })
    expect(d({ ip: '10.1.2.3', port: 5432 }, { entries: [admin('10.1.2.3')] })).toEqual({ pass: false, reason: 'private' })
  })
  it('ignore an admin entry that has run out', () => {
    expect(d({ ip: '10.1.2.3' }, { entries: [admin('10.1.2.3', { until: '2026-12-17T11:59:59Z' })] })).toEqual({ pass: false, reason: 'private' })
    expect(d({ ip: '10.1.2.3' }, { entries: [admin('10.1.2.3', { until: '2026-12-17T12:00:01Z' })] })).toEqual({ pass: true })
  })
  it('pass with private open in monitor mode, not in block mode', () => {
    expect(d({ ip: '10.1.2.3' }, { mode: 'monitor', privateOpen: true })).toEqual({ pass: true })
    expect(d({ ip: '10.1.2.3' }, { mode: 'block', privateOpen: true })).toEqual({ pass: false, reason: 'private' })
    expect(d({ ip: '10.1.2.3' }, { mode: 'block', privateOpen: true, entries: [entry('10.1.2.3')] })).toEqual({ pass: false, reason: 'private' })
  })
  it('are not opened by the base list', () => {
    expect(d({ ip: '10.1.2.3' }, { base: [{ host: '10.1.2.3' }] })).toEqual({ pass: false, reason: 'private' })
    expect(d({ ip: '10.1.2.3', names: ['intra.corp'] }, { base: [{ host: 'intra.corp' }] })).toEqual({ pass: false, reason: 'private' })
  })
})

describe('3. monitor mode', () => {
  it('passes the rest', () => {
    expect(d({ sni: 'anything.example', names: [] }, { mode: 'monitor' })).toEqual({ pass: true })
    expect(d({ port: 22 }, { mode: 'monitor' })).toEqual({ pass: true })
  })
})

describe('4. an address entry', () => {
  it('passes whatever the SNI, on its port', () => {
    expect(d({ sni: 'other.example' }, { entries: [entry('93.184.216.34')] })).toEqual({ pass: true })
    expect(d({ sni: 'other.example', port: 80 }, { entries: [entry('93.184.216.0/24')] })).toEqual({ pass: true })
  })
  it('keeps its port', () => {
    expect(d({ port: 8443 }, { entries: [entry('93.184.216.34')] })).toEqual({ pass: false, reason: 'not-allowed' })
    expect(d({ port: 8443 }, { entries: [entry('93.184.216.34', { port: 8443 })] })).toEqual({ pass: true })
    expect(d({ port: 443 }, { entries: [entry('93.184.216.34', { port: 8443 })] })).toEqual({ pass: false, reason: 'not-allowed' })
  })
  it('counts when it comes from the base list', () => {
    expect(d({}, { base: [{ host: '93.184.216.0/24' }] })).toEqual({ pass: true })
  })
})

describe('5. a TLS name', () => {
  const p = { entries: [entry('example.com')] }
  it('passes when allowed and remembered for the address', () => {
    expect(d({ sni: 'example.com', names: ['example.com'] }, p)).toEqual({ pass: true })
    expect(d({ sni: 'Example.COM.', names: ['example.com'] }, p)).toEqual({ pass: true })
  })
  it('asks for a lookup when allowed and not remembered', () => {
    expect(d({ sni: 'example.com', names: [] }, p)).toEqual({ lookup: 'example.com' })
    expect(d({ sni: 'Example.com.', names: ['other.com'] }, p)).toEqual({ lookup: 'example.com' })
  })
  it('is a mismatch after the lookup did not give the address', () => {
    expect(d({ sni: 'example.com', names: [], looked: true }, p)).toEqual({ pass: false, reason: 'mismatch' })
    expect(d({ sni: 'example.com', names: ['example.com'], looked: true }, p)).toEqual({ pass: true })
  })
  it('is not allowed when the SNI is not, even if another name of the address is', () => {
    expect(d({ sni: 'evil.com', names: ['example.com'] }, p)).toEqual({ pass: false, reason: 'not-allowed' })
    expect(d({ sni: 'evil.com', names: ['example.com'], looked: true }, p)).toEqual({ pass: false, reason: 'not-allowed' })
  })
  it('works with a pattern, and the SNI itself must be remembered', () => {
    const q = { entries: [entry('*.example.com')] }
    expect(d({ sni: 'a.example.com', names: ['a.example.com'] }, q)).toEqual({ pass: true })
    expect(d({ sni: 'a.example.com', names: ['b.example.com'] }, q)).toEqual({ lookup: 'a.example.com' })
    expect(d({ sni: 'example.com', names: ['example.com'] }, q)).toEqual({ pass: false, reason: 'not-allowed' })
  })
  it('works with a base list name', () => {
    expect(d({ sni: 'github.com', names: ['github.com'] }, { base: [{ host: 'github.com' }] })).toEqual({ pass: true })
  })
  it('refuses a SNI that is not a name', () => {
    expect(d({ sni: 'a b', names: ['example.com'] }, p)).toEqual({ pass: false, reason: 'not-allowed' })
    expect(d({ sni: '', names: ['example.com'] }, p)).toEqual({ pass: true })
  })
  it('does not let an address entry for another address allow a name', () => {
    expect(d({ sni: 'example.com', names: ['example.com'] }, { entries: [entry('1.1.1.1')] })).toEqual({ pass: false, reason: 'not-allowed' })
  })
})

describe('6. no TLS name', () => {
  it('passes when a remembered name is allowed on the port', () => {
    expect(d({ names: ['other.com', 'example.com'] }, { entries: [entry('example.com')] })).toEqual({ pass: true })
    expect(d({ names: ['a.example.com'], port: 80 }, { entries: [entry('*.example.com')] })).toEqual({ pass: true })
  })
  it('is refused when none is', () => {
    expect(d({ names: ['other.com'] }, { entries: [entry('example.com')] })).toEqual({ pass: false, reason: 'not-allowed' })
    expect(d({ names: [] }, { entries: [entry('example.com')] })).toEqual({ pass: false, reason: 'not-allowed' })
  })
  it('is refused on a port the entry does not open', () => {
    expect(d({ names: ['example.com'], port: 22 }, { entries: [entry('example.com')] })).toEqual({ pass: false, reason: 'not-allowed' })
    expect(d({ names: ['example.com'], port: 22 }, { entries: [entry('example.com', { port: 22 })] })).toEqual({ pass: true })
  })
})

describe('7. otherwise', () => {
  it('refuses and says not-allowed', () => {
    expect(d({})).toEqual({ pass: false, reason: 'not-allowed' })
  })
})

describe('ports and time', () => {
  it('an entry without a port opens 80 and 443 only', () => {
    const p = { entries: [entry('example.com')] }
    expect(d({ sni: 'example.com', names: ['example.com'], port: 80 }, p)).toEqual({ pass: true })
    expect(d({ sni: 'example.com', names: ['example.com'], port: 443 }, p)).toEqual({ pass: true })
    expect(d({ sni: 'example.com', names: ['example.com'], port: 8080 }, p)).toEqual({ pass: false, reason: 'not-allowed' })
  })
  it('an entry with a port opens exactly that one', () => {
    const p = { entries: [entry('example.com', { port: 22 })] }
    expect(d({ sni: 'example.com', names: ['example.com'], port: 22 }, p)).toEqual({ pass: true })
    expect(d({ sni: 'example.com', names: ['example.com'], port: 443 }, p)).toEqual({ pass: false, reason: 'not-allowed' })
  })
  it('a base entry with a port opens exactly that one', () => {
    const p = { base: [{ host: 'github.com', port: 22 }] }
    expect(d({ sni: 'github.com', names: ['github.com'], port: 22 }, p)).toEqual({ pass: true })
    expect(d({ sni: 'github.com', names: ['github.com'], port: 443 }, p)).toEqual({ pass: false, reason: 'not-allowed' })
  })
  it('an entry whose until is past does not count; one in the future does', () => {
    const c = { sni: 'example.com', names: ['example.com'] }
    expect(d(c, { entries: [entry('example.com', { until: '2026-12-17T11:00:00Z' })] })).toEqual({ pass: false, reason: 'not-allowed' })
    expect(d(c, { entries: [entry('example.com', { until: '2026-12-17T13:00:00Z' })] })).toEqual({ pass: true })
  })
  it('an until that is not a date does not count', () => {
    expect(d({ sni: 'example.com', names: ['example.com'] }, { entries: [entry('example.com', { until: 'soon' })] })).toEqual({ pass: false, reason: 'not-allowed' })
  })
})

describe('input that is not an IPv4 connection', () => {
  it('is refused as not-allowed and never throws, monitor mode too', () => {
    for (const mode of ['block', 'monitor'] as const) {
      for (const ip of ['::1', '::ffff:10.0.0.1', '2001:db8::1', 'garbage', '', '1.2.3', '1.2.3.4.5', '999.1.1.1', '010.0.0.1', '1.2.3.4/8']) {
        expect(d({ ip }, { mode, entries: [admin('0.0.0.0/1'), admin('example.com')] }), ip).toEqual({ pass: false, reason: 'not-allowed' })
      }
    }
    expect(() => decide({ ip: undefined, port: undefined, names: undefined } as any, policy(), now)).not.toThrow()
    expect(decide({ ip: undefined, port: 443, names: [] } as any, policy({ mode: 'monitor' }), now)).toEqual({ pass: false, reason: 'not-allowed' })
  })
  it('refuses a port that is not a port', () => {
    expect(d({ port: 0 }, { mode: 'monitor' })).toEqual({ pass: false, reason: 'not-allowed' })
    expect(d({ port: 70000 }, { mode: 'monitor' })).toEqual({ pass: false, reason: 'not-allowed' })
    expect(d({ port: 1.5 }, { mode: 'monitor' })).toEqual({ pass: false, reason: 'not-allowed' })
  })
  it('skips a garbage entry instead of throwing', () => {
    const p = { entries: [entry('::1'), entry('a b'), entry('*'), entry('example.com')], never: ['evil.com'] }
    expect(d({ sni: 'example.com', names: ['example.com'] }, p)).toEqual({ pass: true })
  })
})

describe('decideName', () => {
  it('refuses a never name in both modes, pattern too', () => {
    for (const mode of ['block', 'monitor'] as const) {
      expect(decideName('Evil.com.', policy({ mode, never: ['evil.com'] }), now)).toBe(false)
      expect(decideName('a.evil.com', policy({ mode, never: ['*.evil.com'] }), now)).toBe(false)
    }
  })
  it('a never name beats an admin entry', () => {
    expect(decideName('evil.com', policy({ never: ['evil.com'], entries: [admin('evil.com')] }), now)).toBe(false)
  })
  it('monitor mode resolves anything else', () => {
    expect(decideName('whatever.example', policy({ mode: 'monitor' }), now)).toBe(true)
  })
  it('block mode resolves a name an entry or the base list allows, on any port', () => {
    expect(decideName('example.com', policy({ entries: [entry('example.com', { port: 8443 })] }), now)).toBe(true)
    expect(decideName('a.example.com', policy({ entries: [entry('*.example.com')] }), now)).toBe(true)
    expect(decideName('GitHub.com.', policy({ base: [{ host: 'github.com', port: 22 }] }), now)).toBe(true)
  })
  it('block mode refuses the rest', () => {
    expect(decideName('example.com', policy(), now)).toBe(false)
    expect(decideName('example.com', policy({ entries: [entry('other.com')] }), now)).toBe(false)
    expect(decideName('example.com', policy({ entries: [entry('*.example.com')] }), now)).toBe(false)
  })
  it('an address entry does not allow a name', () => {
    expect(decideName('example.com', policy({ entries: [entry('93.184.216.34')] }), now)).toBe(false)
  })
  it('an entry that has run out does not allow a name', () => {
    expect(decideName('example.com', policy({ entries: [entry('example.com', { until: '2026-12-17T11:00:00Z' })] }), now)).toBe(false)
  })
  it('refuses a string that is not a name, and an address, in both modes', () => {
    for (const mode of ['block', 'monitor'] as const) {
      expect(decideName('a b', policy({ mode }), now)).toBe(false)
      expect(decideName('', policy({ mode }), now)).toBe(false)
      expect(decideName('1.2.3.4', policy({ mode }), now)).toBe(false)
    }
  })
})

describe('never and remembered names', () => {
  const ev = { ip: '93.1.1.1', port: 80 }
  it('drops a never name from names: an owner entry for it does not pass', () => {
    expect(d({ ...ev, names: ['evil.com'] }, { never: ['evil.com'], entries: [entry('evil.com')] })).toEqual({ pass: false, reason: 'never' })
    expect(d({ ...ev, names: ['a.evil.com'] }, { never: ['*.evil.com'], entries: [entry('*.evil.com')] })).toEqual({ pass: false, reason: 'never' })
  })
  it('a shared address keeps working through its other names', () => {
    const p = { never: ['evil.com'], entries: [entry('evil.com'), entry('good.com')] }
    expect(d({ ...ev, names: ['evil.com', 'good.com'] }, p)).toEqual({ pass: true })
    expect(d({ ...ev, names: ['evil.com', 'other.com'] }, p)).toEqual({ pass: false, reason: 'not-allowed' })
  })
  it('only forbidden names: never, in monitor mode too; none at all: as before', () => {
    expect(d({ ...ev, names: ['Evil.com.'] }, { mode: 'monitor', never: ['evil.com'] })).toEqual({ pass: false, reason: 'never' })
    expect(d({ ...ev, names: [] }, { mode: 'monitor', never: ['evil.com'] })).toEqual({ pass: true })
  })
  it('a private address is not opened by a never name', () => {
    expect(d({ ip: '10.1.1.1', port: 443, names: ['evil.com'] }, { never: ['evil.com'], entries: [admin('evil.com')] })).toEqual({ pass: false, reason: 'never' })
    expect(d({ ip: '10.1.1.1', port: 443, names: ['evil.com', 'intra.corp'] }, { never: ['evil.com'], entries: [admin('evil.com')] })).toEqual({ pass: false, reason: 'private' })
    expect(d({ ip: '10.1.1.1', port: 443, names: ['evil.com', 'intra.corp'] }, { never: ['evil.com'], entries: [admin('intra.corp')] })).toEqual({ pass: true })
  })
})

describe('a broken never list', () => {
  const bad = ['evil.com:443', '', 'a b', '::1', '*', '10.0.0.0/40', '0.0.0.0/0']
  it('refuses everything, as never, in both modes', () => {
    for (const b of bad) for (const mode of ['block', 'monitor'] as const) {
      const p = { mode, never: ['ok.com', b], entries: [admin('93.184.216.34'), admin('example.com')] }
      expect(d({}, p), b).toEqual({ pass: false, reason: 'never' })
      expect(decideName('example.com', policy(p), now), b).toBe(false)
    }
  })
  it('a never list that is not a list, or holds a non-string, is broken', () => {
    expect(d({}, { mode: 'monitor', never: undefined as any })).toEqual({ pass: false, reason: 'never' })
    expect(d({}, { mode: 'monitor', never: [5 as any] })).toEqual({ pass: false, reason: 'never' })
  })
})

describe('the metadata range', () => {
  it('is never, whatever the policy holds', () => {
    for (const mode of ['block', 'monitor'] as const) {
      const p = { mode, privateOpen: true, entries: [admin('169.254.169.254'), admin('169.254.0.0/16')] }
      expect(d({ ip: '169.254.169.254', port: 80 }, p)).toEqual({ pass: false, reason: 'never' })
    }
  })
})

describe('small things', () => {
  it('a stored /0 entry does not count', () => {
    expect(d({}, { entries: [entry('0.0.0.0/0')] })).toEqual({ pass: false, reason: 'not-allowed' })
    expect(d({ ip: '10.1.1.1' }, { entries: [admin('0.0.0.0/0')] })).toEqual({ pass: false, reason: 'private' })
  })
  it('a sni that is not a string is refused', () => {
    expect(d({ sni: 5 as any, names: ['example.com'] }, { entries: [entry('example.com')] })).toEqual({ pass: false, reason: 'not-allowed' })
    expect(d({ sni: null as any }, { mode: 'monitor' })).toEqual({ pass: false, reason: 'not-allowed' })
  })
})

// Ruling 24: in monitor mode Envoy waits for the decision only where decide may refuse by the address alone; anywhere
// else it connects at once, so that a server that speaks first (SSH, SMTP, MySQL) is heard
describe('carefulRanges: where decide may refuse in monitor mode', () => {
  const never = ['169.254.0.0/16', '10.213.0.0/16', '10.214.0.0/16', '198.51.100.0/24', 'tracker.example']
  const classes: Array<[string, string]> = [
    ['the metadata address', '169.254.169.254'], ['the sandbox pool (never)', '10.213.0.5'], ['egress-net (never)', '10.214.1.1'],
    ['a never range', '198.51.100.7'], ['a private address', '10.1.2.3'], ['another private range', '192.168.1.1'],
    ['the host (HOST_ADDRESSES)', '203.0.113.9'], ['the loopback', '127.0.0.1'], ['a public address', '93.184.216.34'],
  ]
  for (const privateOpen of [false, true]) {
    it(`private open ${privateOpen}: careful holds exactly what decide refuses, and the loopback always`, () => {
      const p = policy({ mode: 'monitor', privateOpen, never, hostRanges: ['203.0.113.0/24'] })
      const careful = carefulRanges(p)
      for (const [what, ip] of classes) {
        const refused = 'pass' in d({ ip, port: 3306 }, p) && !(d({ ip, port: 3306 }, p) as { pass: boolean }).pass
        const waits = inRanges(ip, careful)
        expect(waits, `${what} (${ip}): refused ${refused}`).toBe(refused || ip.startsWith('127.'))
      }
    })
  }
  it('private open: the host\'s addresses connect at once, as decide lets them pass (no wait for a greeting)', () => {
    const careful = carefulRanges(policy({ mode: 'monitor', privateOpen: true, never, hostRanges: ['203.0.113.0/24'] }))
    expect(inRanges('203.0.113.9', careful)).toBe(false)
    expect(inRanges('10.1.2.3', careful)).toBe(false)
  })
  it('a broken never list: everything waits, as decide refuses everything', () => {
    expect(carefulRanges(policy({ mode: 'monitor', never: ['a:1'] }))).toEqual(['0.0.0.0/0'])
  })
})

// I3: the waiting list's "allowed" (seen.ts) is targetAllowed, beside decide: the same cases, both functions, same answers
describe('targetAllowed agrees with decide', () => {
  const full = (p: Partial<Policy>): Policy => policy(p)
  it.each(TARGET_CASES)('$why', c => {
    const p = full(c.policy)
    const name = !isAddress(c.target.host)
    const ips = name ? c.addresses : [c.target.host]
    const port = c.target.port!
    const verdicts = ips.map(ip => decide({ ip, port, names: name ? [c.target.host] : [] }, p, CASE_NOW))
    expect(verdicts.length).toBeGreaterThan(0)
    expect(verdicts.every(v => 'pass' in v && v.pass), JSON.stringify(verdicts)).toBe(c.pass)
    expect(targetAllowed(c.target, p, CASE_NOW, { addresses: c.addresses })).toBe(c.pass)
  })
  it('a line refused as private before, its addresses forgotten: only what opens a private address allows it', () => {
    const t = { host: 'db.corp.example', port: 5432 }
    expect(targetAllowed(t, policy({ mode: 'monitor' }), now, { private: true })).toBe(false)
    expect(targetAllowed(t, policy({ entries: [entry('db.corp.example', { port: 5432 })] }), now, { private: true })).toBe(false)
    expect(targetAllowed(t, policy({ mode: 'monitor', privateOpen: true }), now, { private: true })).toBe(true)
    expect(targetAllowed(t, policy({ entries: [admin('db.corp.example', { port: 5432 })] }), now, { private: true })).toBe(true)
  })
  it('a broken never list: nothing', () => {
    expect(targetAllowed({ host: 'example.org' }, policy({ mode: 'monitor', never: ['a:1'] }), now)).toBe(false)
  })
})

describe('ping entries (an admin\'s, no port)', () => {
  const ping = (host: string, over: Partial<Entry> = {}) => admin(host, { ping: true, ...over })
  it('open no connection, to the name or the address, in either mode', () => {
    const p = { entries: [ping('example.com'), ping('93.184.216.34'), ping('*.example.org')] }
    expect(d({ sni: 'example.com', names: ['example.com'] }, p)).toEqual({ pass: false, reason: 'not-allowed' })
    expect(d({ ip: '93.184.216.34', port: 443 }, p)).toEqual({ pass: false, reason: 'not-allowed' })
    expect(d({ ip: '10.0.0.5', names: ['example.com'] }, { ...p, mode: 'monitor' })).toEqual({ pass: false, reason: 'private' })
    expect(targetAllowed({ host: 'example.com' }, policy(p), now)).toBe(false)
    expect(targetAllowed({ host: '93.184.216.34', port: 443 }, policy(p), now)).toBe(false)
  })
  it('do not allow their names as a connection entry does (decideName), but pingName lets dns.ts answer their A records', () => {
    const p = policy({ entries: [ping('example.com'), ping('*.example.org')] })
    expect(decideName('example.com', p, now)).toBe(false)
    expect(decideName('a.example.org', p, now)).toBe(false)
    expect(pingName('Example.com.', p, now)).toBe(true)
    expect(pingName('a.example.org', p, now)).toBe(true)
    expect(pingName('example.org', p, now)).toBe(false)
    expect(pingName('example.com', policy({ entries: [ping('example.com')], never: ['example.com'] }), now)).toBe(false)
    expect(pingName('example.com', policy({ entries: [ping('example.com', { until: '2026-12-17T11:00:00Z' })] }), now)).toBe(false)
    expect(pingName('example.com', policy({ entries: [admin('example.com')] }), now)).toBe(false)
  })
  it('pingUntil: until when ping may go to what a name resolves to, or an address: the latest entry, Infinity for until removed', () => {
    const at = now.getTime()
    const p = policy({ entries: [ping('example.com', { until: '2026-12-17T12:30:00Z' }), ping('*.example.com', { until: '2026-12-17T12:45:00Z' }), ping('1.1.1.1'), admin('example.net')] })
    expect(pingUntil({ name: 'www.example.com' }, p, now)).toBe(at + 45 * 60_000)
    expect(pingUntil({ name: 'example.com' }, p, now)).toBe(at + 30 * 60_000)
    expect(pingUntil({ address: '1.1.1.1' }, p, now)).toBe(Infinity)
    // Not a ping entry, run out, a name for an address entry, an address for a name
    expect(pingUntil({ name: 'example.net' }, p, now)).toBeNull()
    expect(pingUntil({ name: 'example.com' }, policy({ entries: [ping('example.com', { until: '2026-12-17T11:00:00Z' })] }), now)).toBeNull()
    expect(pingUntil({ address: '1.1.1.2' }, p, now)).toBeNull()
    expect(pingUntil({ name: '1.1.1.1' }, p, now)).toBeNull()
    // A never name: nothing; a broken never list: nothing
    expect(pingUntil({ name: 'example.com' }, { ...p, never: ['*.com'] }, now)).toBeNull()
    expect(pingUntil({ address: '1.1.1.1' }, { ...p, never: ['a:1'] }, now)).toBeNull()
  })
  it('pingAddressOk: never a private address, the host\'s, the never list\'s or the metadata range\'s', () => {
    expect(pingAddressOk('1.1.1.1', policy())).toBe(true)
    for (const ip of ['10.0.0.1', '192.168.1.1', '127.0.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255']) expect(pingAddressOk(ip, policy()), ip).toBe(false)
    expect(pingAddressOk('203.0.113.5', policy({ hostRanges: ['203.0.113.0/24'] }))).toBe(false)
    expect(pingAddressOk('8.8.8.8', policy({ never: ['8.8.0.0/16'] }))).toBe(false)
    expect(pingAddressOk('8.8.8.8', policy({ never: ['a:1'] }))).toBe(false)
    for (const bad of ['1.1.1.1/32', '01.1.1.1', '::1', '', 'x']) expect(pingAddressOk(bad, policy()), bad).toBe(false)
  })
})
