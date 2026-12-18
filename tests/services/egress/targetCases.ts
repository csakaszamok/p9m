import type { Entry, Policy } from '../../../services/egress/decide'
import { parseTarget, type Target } from '../../../services/egress/addresses'

/**
 * Targets as the waiting list and a request name them, with what decide knows of them (a name's remembered addresses),
 * and whether a connection to each of those addresses passes. decide.test.ts asks decide for every address, and
 * targetAllowed for the target: both must give `pass` (I3: the waiting list never says "allowed" where decide refuses).
 */
export interface TargetCase { why: string; policy: Partial<Policy>; target: Target; addresses: string[]; pass: boolean }

const at = '2026-12-01T00:00:00Z'
const owner = (host: string, over: Partial<Entry> = {}): Entry => ({ host, by: 'u', role: 'user', at, ...over })
const admin = (host: string, over: Partial<Entry> = {}): Entry => owner(host, { role: 'admin', by: 'root', ...over })
const base = (...t: string[]) => t.map(x => parseTarget(x)!)

export const NOW = new Date('2026-12-17T12:00:00Z')

export const TARGET_CASES: TargetCase[] = [
  { why: 'monitor: a name that resolves to a private address is refused', policy: { mode: 'monitor' }, target: { host: 'db.corp.example', port: 5432 }, addresses: ['10.1.2.3'], pass: false },
  { why: 'monitor, private open: the same passes', policy: { mode: 'monitor', privateOpen: true }, target: { host: 'db.corp.example', port: 5432 }, addresses: ['10.1.2.3'], pass: true },
  { why: 'monitor: a name with public addresses', policy: { mode: 'monitor' }, target: { host: 'example.org', port: 443 }, addresses: ['93.184.216.34', '93.184.216.35'], pass: true },
  { why: 'monitor: one of its addresses private', policy: { mode: 'monitor' }, target: { host: 'mixed.example', port: 443 }, addresses: ['93.184.216.34', '192.168.1.5'], pass: false },
  { why: "block: an owner's entry for a name that resolves to a private address", policy: { entries: [owner('db.corp.example', { port: 5432 })] }, target: { host: 'db.corp.example', port: 5432 }, addresses: ['10.1.2.3'], pass: false },
  { why: "block: an admin's entry for it", policy: { entries: [admin('db.corp.example', { port: 5432 })] }, target: { host: 'db.corp.example', port: 5432 }, addresses: ['10.1.2.3'], pass: true },
  { why: "block: an owner's entry without a port, on 443", policy: { entries: [owner('api.example.org')] }, target: { host: 'api.example.org', port: 443 }, addresses: ['203.0.113.5'], pass: true },
  { why: "block: the same entry, another port", policy: { entries: [owner('api.example.org')] }, target: { host: 'api.example.org', port: 8443 }, addresses: ['203.0.113.5'], pass: false },
  { why: "block: an owner's pattern", policy: { entries: [owner('*.example.org')] }, target: { host: 'a.example.org', port: 443 }, addresses: ['203.0.113.20'], pass: true },
  { why: 'block: the base list', policy: { base: base('github.com') }, target: { host: 'github.com', port: 443 }, addresses: ['140.82.112.3'], pass: true },
  { why: 'block: the base list never opens a private address', policy: { base: base('internal.example') }, target: { host: 'internal.example', port: 443 }, addresses: ['192.168.1.5'], pass: false },
  { why: 'block: nothing allows it', policy: {}, target: { host: 'www.iana.org', port: 443 }, addresses: ['192.0.43.8'], pass: false },
  { why: 'block: an entry run out', policy: { entries: [owner('example.org', { until: '2026-12-17T11:00:00Z' })] }, target: { host: 'example.org', port: 443 }, addresses: ['93.184.216.34'], pass: false },
  { why: 'a never name, in monitor mode too', policy: { mode: 'monitor', never: ['evil.example'] }, target: { host: 'evil.example', port: 443 }, addresses: ['203.0.113.9'], pass: false },
  { why: 'a name that resolves into a never range', policy: { mode: 'monitor', never: ['203.0.113.0/24'] }, target: { host: 'x.example', port: 443 }, addresses: ['203.0.113.7'], pass: false },
  { why: "a name that resolves to the host's own address", policy: { mode: 'monitor', hostRanges: ['198.51.100.0/24'] }, target: { host: 'myhost.example', port: 22 }, addresses: ['198.51.100.10'], pass: false },
  { why: "block: an admin's range opens a private address", policy: { entries: [admin('10.0.0.0/24', { port: 5432 })] }, target: { host: '10.0.0.5', port: 5432 }, addresses: [], pass: true },
  { why: "block: an owner's range does not", policy: { entries: [owner('10.0.0.0/24', { port: 5432 })] }, target: { host: '10.0.0.5', port: 5432 }, addresses: [], pass: false },
  { why: 'monitor: a public address', policy: { mode: 'monitor' }, target: { host: '8.8.8.8', port: 443 }, addresses: [], pass: true },
  { why: 'the metadata address, whatever allows it', policy: { mode: 'monitor', privateOpen: true, entries: [admin('169.254.169.254', { port: 80 })] }, target: { host: '169.254.169.254', port: 80 }, addresses: [], pass: false },
]
