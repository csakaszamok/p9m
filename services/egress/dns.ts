import crypto from 'node:crypto'
import dgram from 'node:dgram'
import dns from 'node:dns'
import net from 'node:net'
import packet from 'dns-packet'
import { sandboxDir } from '../sandboxPaths'
import { ownHosts } from '../uiHost'
import { findSandboxDirByHost } from '../wake'
import { PRIVATE_RANGES, inRanges, isAddress, nameMatches, normalName } from './addresses'
import { decideName, pingName } from './decide'
import { KEYS_NAME } from './envoyConfig'
import { addressesOf } from './gateways'
import { pingLookup } from './ping'
import { noteRefused, rememberNames } from './seen'
import { policyOf } from './settings'

/**
 * Every DNS question a sandbox asks, whatever server it names, comes here through its gateway. A name it may not
 * resolve is refused without asking anyone outside, so its questions cannot carry data out.
 */

/** The page a sandbox sees at http://egress.p9m: answered with its gateway's address */
export const INSIDE_NAME = 'egress.p9m'
/** Both at the gateway's port 80, which tells them apart (envoyConfig.ts) */
const AT_GATEWAY = new Set([INSIDE_NAME, KEYS_NAME])
/** A question is one name: far less than this. Larger packets get no answer. */
export const MAX_QUERY = 512
const UPSTREAM_MS = 2000
const MAX_ANSWER = 65535
const EMPTY = Buffer.alloc(0)
const MAX_UDP = 1232
const NOERROR = 0, SERVFAIL = 2, NXDOMAIN = 3, REFUSED = 5
/** Not asked of anyone: the sandbox has no IPv6, and HTTPS / SVCB records would hide the name inside TLS */
const EMPTY_TYPES = new Set(['AAAA', 'UNKNOWN_64', 'UNKNOWN_65'])

/** This server's own names (the UI, the users' host, the registry, the Hub, every sandbox's app, Docker and TCP addresses, a granted app name): the sandbox reaches them through its own socat. */
export function ownAddress(host: string): boolean {
  const h = normalName(host)
  if (h === null) return false
  if (ownHosts().includes(h)) return true
  // Reading the sandbox directories for every question would be the sandbox's to set going: a few seconds' cache
  const now = Date.now()
  const hit = ownCache.get(h)
  if (hit && now - hit.at < OWN_MS && now >= hit.at) return hit.own
  const own = findSandboxDirByHost(h) !== null
  if (ownCache.size >= OWN_CACHE) ownCache.clear()
  ownCache.set(h, { at: now, own })
  return own
}

const OWN_MS = 5000
const OWN_CACHE = 1000
const ownCache = new Map<string, { at: number; own: boolean }>()

/** What a UDP answer may be: 512 bytes without EDNS, else what the query advertises, never more than 1232. */
export function udpLimit(query: Buffer): number {
  try {
    const opt = (packet.decode(query).additionals ?? []).find(a => a.type === 'OPT') as { udpPayloadSize?: number } | undefined
    const size = opt?.udpPayloadSize
    return typeof size === 'number' ? Math.min(Math.max(size, 512), MAX_UDP) : 512
  } catch { return 512 }
}

/** REFUSED for this query (a limit was reached); empty when it is not one. */
export function refused(query: Buffer): Buffer {
  try {
    const q = packet.decode(query)
    return q.type === 'query' ? reply(q, REFUSED) : EMPTY
  } catch { return EMPTY }
}

function reply(q: packet.Packet, rcode: number, answers: packet.Answer[] = []): Buffer {
  const rd = (q.flags ?? 0) & packet.RECURSION_DESIRED
  return packet.encode({ type: 'response', id: q.id, flags: rd | packet.RECURSION_AVAILABLE | rcode, questions: q.questions, answers })
}

/** REFUSED with the query's id and nothing else: when even reading it back failed */
function bareRefused(query: Buffer): Buffer {
  const b = Buffer.alloc(12)
  query.copy(b, 0, 0, 2)
  b.writeUInt16BE(0x8000 | REFUSED, 2)
  return b
}

/** Too large for UDP: the header and the question with TC set, so that the client asks again over TCP. */
export function truncated(query: Buffer): Buffer {
  try {
    const q = packet.decode(query)
    return packet.encode({ type: 'response', id: q.id, flags: ((q.flags ?? 0) & packet.RECURSION_DESIRED) | packet.RECURSION_AVAILABLE | packet.TRUNCATED_RESPONSE, questions: q.questions })
  } catch { return bareRefused(query) }
}

/** How many bytes the uncompressed name at `at` takes, its closing zero included; -1 for anything else */
function nameLength(b: Buffer, at: number): number {
  let i = at
  while (i < b.length) {
    const len = b[i]
    if (len === 0) return i + 1 - at
    if (len & 0xc0) return -1
    i += 1 + len
  }
  return -1
}

/** Whether the uncompressed names at `a[at]` and `b[bt]` are split into labels of the same lengths, one by one */
function sameLabels(a: Buffer, at: number, b: Buffer, bt: number): boolean {
  for (;;) {
    if (at >= a.length || bt >= b.length || a[at] !== b[bt]) return false
    if (a[at] === 0) return true
    at += 1 + a[at]; bt += 1 + b[bt]
  }
}

/** The address of a reverse name (d.c.b.a.in-addr.arpa); null for anything else under in-addr.arpa */
function reverseOf(host: string): string | null {
  const parts = host.split('.').slice(0, -2)
  if (parts.length !== 4) return null
  const ip = parts.reverse().join('.')
  return isAddress(ip) && !ip.includes('/') ? ip : null
}

/** The asked name and the names a CNAME chain from it leads to */
function chainOf(host: string, answers: packet.Answer[]): Set<string> {
  const chain = new Set([host])
  for (let changed = true, rounds = 0; changed && rounds < 16; rounds++) {
    changed = false
    for (const a of answers) {
      const from = normalName(a.name)
      const to = a.type === 'CNAME' && typeof a.data === 'string' ? normalName(a.data) : null
      if (from && to && chain.has(from) && !chain.has(to)) { chain.add(to); changed = true }
    }
  }
  return chain
}

/**
 * The answer to a sandbox's DNS packet; an empty buffer when there is none to give (not a question, too large,
 * unreadable). Never throws.
 */
export async function answer(name: string, query: Buffer, resolve: (q: Buffer) => Promise<Buffer> = askUpstream): Promise<Buffer> {
  if (!Buffer.isBuffer(query) || query.length < 12 || query.length > MAX_QUERY) return EMPTY
  let q: packet.Packet
  try { q = packet.decode(query) } catch { return EMPTY }
  try {
    if (q.type !== 'query') return EMPTY
    // opcode QUERY only
    if (((q.flags ?? 0) >> 11) & 0xf || q.questions?.length !== 1 || !sandboxDir(name)) return reply(q, REFUSED)
    const question = q.questions[0]
    const host = normalName(question.name)
    if (question.class !== 'IN' || host === null) return reply(q, REFUSED)

    if (AT_GATEWAY.has(host) || ownAddress(host)) {
      const at = addressesOf(name)
      if (!at) return reply(q, REFUSED)
      const ip = AT_GATEWAY.has(host) ? at.gateway : at.socat
      return reply(q, NOERROR, question.type === 'A' ? [{ name: question.name, type: 'A', ttl: 60, data: ip }] : [])
    }

    // Docker's resolver would answer the names of Purgatorium's neighbours (docker-filter, traefik...)
    if (!host.includes('.')) return reply(q, REFUSED)
    const p = policyOf(name)
    // Reverse names of private addresses would tell the names of the host's networks: never asked
    if (host === 'ip6.arpa' || host.endsWith('.ip6.arpa')) return reply(q, REFUSED)
    if (host === 'in-addr.arpa' || host.endsWith('.in-addr.arpa')) {
      const ip = reverseOf(host)
      if (!ip || inRanges(ip, [...PRIVATE_RANGES, ...p.hostRanges, ...p.never.filter(r => isAddress(r))])) return reply(q, REFUSED)
    }
    const now = new Date()
    // A name only an admin's ping entry names: its A records, ping needs the address; any other type gets an empty
    // answer, not asked upstream, so a ping entry (a *.name one above all) carries no TXT or other records in
    const forPing = !decideName(host, p, now) && pingName(host, p, now)
    if (!forPing && !decideName(host, p, now)) {
      // Reverse names are no destination; a never name is only blocked (nobody can allow it)
      const never = p.never.some(n => !isAddress(n) && nameMatches(n, host))
      if (!host.endsWith('.arpa')) noteRefused(name, { host }, never ? 'never' : 'not-allowed')
      return reply(q, REFUSED)
    }
    if (EMPTY_TYPES.has(question.type) || (forPing && question.type !== 'A')) return reply(q, NOERROR)

    // Only the question goes out: a fresh id, no flags but RD, nothing else of the sandbox's packet
    const id = crypto.randomInt(0, 65536)
    const asked = { name: host, type: question.type, class: 'IN' as const }
    let up: Buffer
    let r: packet.Packet
    try {
      up = await resolve(packet.encode({ type: 'query', id, flags: packet.RECURSION_DESIRED, questions: [asked] }))
      if (!Buffer.isBuffer(up) || up.length < 12 || up.length > MAX_ANSWER) return reply(q, SERVFAIL)
      r = packet.decode(up)
    } catch { return reply(q, SERVFAIL) }
    const rq = r.questions ?? []
    if (r.type !== 'response' || r.id !== id || rq.length !== 1 || normalName(rq[0].name) !== host || rq[0].type !== asked.type || rq[0].class !== 'IN') {
      return reply(q, SERVFAIL)
    }
    const answers = r.answers ?? []
    // A name that is not there, and one that resolves into Purgatorium's own networks, the sandboxes', egress-net or
    // the metadata range (a name of the sandbox's own pointing inside, a container's or another sandbox's name on
    // Purgatorium's networks), get the same answer, byte for byte: a sandbox cannot tell which names exist there
    if (((r.flags ?? 0) & 0xf) === NXDOMAIN) return reply(q, NXDOMAIN)
    const never = p.never.filter(n => isAddress(n))
    const all = [...answers, ...(r.authorities ?? []), ...(r.additionals ?? [])]
    if (all.some(a => a.type === 'A' && typeof a.data === 'string' && inRanges(a.data, never))) return reply(q, NXDOMAIN)
    const chain = chainOf(host, answers)
    // A never name reached through the asked name's CNAME chain is refused as that name would be
    if ([...chain].some(n => n !== host && p.never.some(x => !isAddress(x) && nameMatches(x, n)))) {
      noteRefused(name, { host }, 'never')
      return reply(q, REFUSED)
    }
    const onChain = answers.flatMap(a => a.type === 'A' && typeof a.data === 'string' && chain.has(normalName(a.name) ?? '') ? [{ ip: a.data, ttl: a.ttl }] : [])
    const ips = onChain.map(a => a.ip)
    if (ips.length) {
      rememberNames(name, host, ips)
      // A name an admin allowed ping to: its addresses go to the gateway's set, without the answer waiting for it
      pingLookup(name, host, ips)
    }
    // For ping alone: an answer of Purgatorium's own, the chain's A records under the asked name and nothing else of
    // what came (no CNAME whose target names carry data, no record off the chain, no authority or additional section)
    if (forPing) return reply(q, NOERROR, onChain.map(a => ({ name: question.name, type: 'A' as const, ttl: Math.min(Math.max(Number(a.ttl) || 0, 0), 3600), data: a.ip })))
    // The sandbox's own question goes back as it sent it (a client that varies the letter case checks it): in place
    // when its name is split into labels of the same lengths (an international name and its punycode may be as
    // long in all but not label by label: the answer's pointers would then read a garbled name), else the answer
    // is written anew around it
    const own = nameLength(query, 12), theirs = nameLength(up, 12)
    if (own > 0 && own === theirs && sameLabels(query, 12, up, 12)) {
      const back = Buffer.from(up)
      back.writeUInt16BE(q.id ?? 0, 0)
      query.copy(back, 12, 12, 12 + own)
      return back
    }
    return packet.encode({ type: 'response', id: q.id, flags: r.flags, questions: [question], answers: r.answers, authorities: r.authorities, additionals: r.additionals })
  } catch (err) {
    console.error(`[egress] ${name}: DNS answer failed (${err instanceof Error ? err.message : err}): refused`)
    try { return reply(q, REFUSED) } catch { return bareRefused(query) }
  }
}

/** This container's own resolver (resolv.conf), over UDP; over TCP when the answer was cut. */
async function askUpstream(q: Buffer): Promise<Buffer> {
  const m = /^(\d+\.\d+\.\d+\.\d+)(?::(\d+))?$/.exec(dns.getServers()[0] ?? '')
  if (!m) throw new Error('no IPv4 resolver')
  const host = m[1], port = Number(m[2] ?? 53)
  const r = await overUdp(host, port, q)
  return r.length >= 4 && (r.readUInt16BE(2) & packet.TRUNCATED_RESPONSE) ? overTcp(host, port, q) : r
}

function overUdp(host: string, port: number, q: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const s = dgram.createSocket('udp4')
    const done = (err: Error | null, b?: Buffer) => { clearTimeout(t); s.close(); err ? reject(err) : resolve(b!) }
    const t = setTimeout(() => done(new Error('timeout')), UPSTREAM_MS)
    s.on('error', e => done(e))
    // Only the answer with our id
    s.on('message', (b, from) => { if (from.address === host && b.length >= 2 && b.readUInt16BE(0) === q.readUInt16BE(0)) done(null, b) })
    s.send(q, port, host)
  })
}

function overTcp(host: string, port: number, q: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let got = Buffer.alloc(0)
    const c = net.connect(port, host, () => { const len = Buffer.alloc(2); len.writeUInt16BE(q.length); c.write(Buffer.concat([len, q])) })
    const done = (err: Error | null, b?: Buffer) => { clearTimeout(t); c.destroy(); err ? reject(err) : resolve(b!) }
    const t = setTimeout(() => done(new Error('timeout')), UPSTREAM_MS)
    c.on('error', e => done(e))
    c.on('data', d => {
      got = Buffer.concat([got, d])
      if (got.length > MAX_ANSWER + 2) return done(new Error('too large'))
      if (got.length >= 2 && got.length >= 2 + got.readUInt16BE(0)) done(null, got.subarray(2, 2 + got.readUInt16BE(0)))
    })
    c.on('close', () => done(new Error('closed')))
  })
}
