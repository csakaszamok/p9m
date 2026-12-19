import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-egress-dropped-'))
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))
vi.stubEnv('EGRESS_SETTINGS_FILE', path.join(root, 'egress.json'))
vi.stubEnv('EGRESS_SEEN_DIR', path.join(root, 'egress'))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
vi.mock('../../../services/egress/audit', () => ({ noteBlocked: vi.fn(), forgetBlocked: vi.fn() }))

const { parseDropped, droppedOf, _resetDroppedForTests, DROPPED_LIMIT } = await import('../../../services/egress/dropped')
const { DROPPED_READ } = await import('../../../services/egress/image')
const seen = await import('../../../services/egress/seen')
const { forgetSandboxDir } = await import('../../../services/sandboxPaths')

const NOW = Date.parse('2026-12-19T12:00:00Z')
const S = 'p9m-a'

/** nft -j list set inet egress dropped, as nftables 1.0.2 prints it (images/egress, Ubuntu 22.04) */
const elem = (addr: string, proto: number | string, port: number, packets: number, expires = 86400) =>
  ({ elem: { val: { concat: [addr, proto, port] }, expires, counter: { packets, bytes: packets * 84 } } })
const listing = (elems: unknown[] | undefined, over: Record<string, unknown> = {}) => JSON.stringify({ nftables: [
  { metainfo: { version: '1.0.2', release_name: 'Lester Gooch', json_schema_version: 1 } },
  { set: { family: 'inet', name: 'dropped', table: 'egress', type: ['ipv4_addr', 'inet_proto', 'inet_service'], handle: 2, size: 100, flags: ['timeout'], timeout: 86400, ...(elems ? { elem: elems } : {}), ...over } },
] })

beforeEach(() => {
  _resetDroppedForTests()
  fs.rmSync(path.join(root, 'sandboxes'), { recursive: true, force: true })
  fs.rmSync(path.join(root, 'egress'), { recursive: true, force: true })
  fs.mkdirSync(path.join(root, 'sandboxes', 'admin', S), { recursive: true })
  fs.writeFileSync(path.join(root, 'sandboxes', 'admin', S, 'docker-compose.yml'), 'services: {}\n')
  forgetSandboxDir()
  seen.forget(S)
})

describe('the set as nft prints it', () => {
  it('ping, UDP with its port, another protocol: each with its count and when it was last seen, the newest first', () => {
    const out = parseDropped(listing([
      elem('94.199.48.135', 1, 0, 12, 86400 - 180),
      elem('198.51.100.2', 17, 9999, 1, 86400 - 5),
      elem('203.0.113.9', 47, 0, 3, 86400 - 3600),
    ]), NOW)
    expect(out).toEqual([
      { protocol: 'udp', address: '198.51.100.2', port: 9999, count: 1, last: new Date(NOW - 5000).toISOString() },
      { protocol: 'icmp', address: '94.199.48.135', count: 12, last: new Date(NOW - 180_000).toISOString() },
      { protocol: 'other', address: '203.0.113.9', count: 3, last: new Date(NOW - 3600_000).toISOString() },
    ])
  })
  it('protocols by name too, as another nft may print them', () => {
    expect(parseDropped(listing([elem('192.0.2.1', 'icmp', 0, 1), elem('192.0.2.2', 'udp', 53, 1)]), NOW)!.map(d => d.protocol)).toEqual(['icmp', 'udp'])
  })
  it('an empty set: none; another set, no set, not JSON: not the reading', () => {
    expect(parseDropped(listing(undefined), NOW)).toEqual([])
    expect(parseDropped(listing([], { name: 'other' }), NOW)).toBeNull()
    expect(parseDropped(JSON.stringify({ nftables: [{ metainfo: {} }] }), NOW)).toBeNull()
    expect(parseDropped('Error: No such file or directory', NOW)).toBeNull()
    expect(parseDropped('null', NOW)).toBeNull()
  })
  it('an element that is not one is left out, the rest stays', () => {
    const out = parseDropped(listing([
      elem('not-an-address', 1, 0, 1), elem('2001:db8::1', 1, 0, 1), elem('999.1.1.1', 1, 0, 1), { elem: { val: { concat: ['192.0.2.1', 1] } } },
      { elem: { val: '192.0.2.1' } }, null, 'x', elem('192.0.2.8', 17, 70000, 1), elem('192.0.2.9', 1, 0, -4), elem('192.0.2.10', 17, 0, 2),
      elem('192.0.2.7', 1, 0, 2),
    ]), NOW)!
    expect(out.map(d => [d.address, d.count, d.port])).toEqual([['192.0.2.10', 2, undefined], ['192.0.2.7', 2, undefined], ['192.0.2.9', 0, undefined]])
  })
  it('an element without a counter or a time: counted 0, seen now; a time out of range is kept within the 24 hours', () => {
    const out = parseDropped(listing([{ elem: { val: { concat: ['192.0.2.1', 1, 0] } } }, { concat: ['192.0.2.2', 1, 0] }, elem('192.0.2.3', 1, 0, 1, -50), elem('192.0.2.4', 1, 0, 1, 99999)]), NOW)!
    expect(out).toEqual(expect.arrayContaining([
      { protocol: 'icmp', address: '192.0.2.1', count: 0, last: new Date(NOW).toISOString() },
      { protocol: 'icmp', address: '192.0.2.2', count: 0, last: new Date(NOW).toISOString() },
      { protocol: 'icmp', address: '192.0.2.3', count: 1, last: new Date(NOW - 86400_000).toISOString() },
      { protocol: 'icmp', address: '192.0.2.4', count: 1, last: new Date(NOW).toISOString() },
    ]))
  })
  it('two other protocols to one address are one line', () => {
    expect(parseDropped(listing([elem('192.0.2.1', 47, 0, 2, 86000), elem('192.0.2.1', 50, 0, 3, 86300)]), NOW))
      .toEqual([{ protocol: 'other', address: '192.0.2.1', count: 5, last: new Date(NOW - 100_000).toISOString() }])
  })
  it(`at most ${100} lines, the newest`, () => {
    expect(DROPPED_LIMIT).toBe(100)
    const many = Array.from({ length: 150 }, (_, i) => elem(`192.0.2.${i + 1}`, 1, 0, 1, 86400 - i))
    const out = parseDropped(listing(many), NOW)!
    expect(out).toHaveLength(100)
    expect(out[0].address).toBe('192.0.2.1')
    expect(out[99].address).toBe('192.0.2.100')
  })
})

describe('reading it from the gateway', () => {
  const ran = (stdout: string, code = 0) => vi.fn(async (_c: string, _cmd: string[], _o: { maxBytes: number; timeoutMs: number }) => ({ code, stdout, stderr: '' }))

  it("runs the one command in the sandbox's gateway, with a limit on its output and time", async () => {
    const run = ran(listing([elem('94.199.48.135', 1, 0, 2)]))
    expect(await droppedOf(S, { run, now: () => NOW })).toEqual([{ protocol: 'icmp', address: '94.199.48.135', count: 2, last: new Date(NOW).toISOString() }])
    expect(run).toHaveBeenCalledWith(`${S}-egress`, DROPPED_READ, { maxBytes: expect.any(Number), timeoutMs: expect.any(Number) })
    const o = run.mock.calls[0][2]
    expect(o.maxBytes).toBeGreaterThanOrEqual(64 * 1024)
    expect(o.timeoutMs).toBeLessThanOrEqual(5000)
  })
  it('names: those the sandbox itself looked up for the address in the last 24 hours; else the address alone', async () => {
    seen.rememberNames(S, 'prog.hu', ['94.199.48.135'])
    seen.rememberNames(S, 'www.prog.hu', ['94.199.48.135'])
    const out = await droppedOf(S, { run: ran(listing([elem('94.199.48.135', 1, 0, 2), elem('198.51.100.2', 17, 9999, 1)])), now: () => NOW })
    expect(out!.find(d => d.address === '94.199.48.135')!.names).toEqual(['prog.hu', 'www.prog.hu'])
    expect(out!.find(d => d.address === '198.51.100.2')).not.toHaveProperty('names')
  })
  it('a failure leaves it out (null), never throws: an exit code, no answer in time, an error, output that is not the set', async () => {
    expect(await droppedOf(S, { run: ran('Error: No such file or directory', 1), now: () => NOW })).toBeNull()
    _resetDroppedForTests()
    expect(await droppedOf(S, { run: vi.fn(async () => { throw new Error('container is not running') }), now: () => NOW })).toBeNull()
    _resetDroppedForTests()
    expect(await droppedOf(S, { run: ran('garbage'), now: () => NOW })).toBeNull()
    _resetDroppedForTests()
    vi.useFakeTimers()
    try {
      const hung = droppedOf(S, { run: vi.fn(() => new Promise<never>(() => {})), now: () => NOW })
      await vi.advanceTimersByTimeAsync(5000)
      expect(await hung).toBeNull()
    } finally { vi.useRealTimers() }
  })
  it('not a sandbox name: nothing run', async () => {
    const run = ran(listing([]))
    expect(await droppedOf('../etc', { run, now: () => NOW })).toBeNull()
    expect(run).not.toHaveBeenCalled()
  })
  it('read at most once in 10 seconds per sandbox (the tab polls every 5), failures too; asked at once, one run', async () => {
    let t = NOW
    const run = ran(listing([elem('192.0.2.1', 1, 0, 1)]))
    await Promise.all([droppedOf(S, { run, now: () => t }), droppedOf(S, { run, now: () => t })])
    t += 5000
    await droppedOf(S, { run, now: () => t })
    expect(run).toHaveBeenCalledTimes(1)
    t += 5001
    await droppedOf(S, { run, now: () => t })
    expect(run).toHaveBeenCalledTimes(2)
    const failing = ran('', 1)
    await droppedOf('p9m-b', { run: failing, now: () => t })
    await droppedOf('p9m-b', { run: failing, now: () => t + 9000 })
    expect(failing).toHaveBeenCalledTimes(1)
  })
  it('names are read anew from the cached set at every ask', async () => {
    const run = ran(listing([elem('94.199.48.135', 1, 0, 2)]))
    expect((await droppedOf(S, { run, now: () => NOW }))![0]).not.toHaveProperty('names')
    seen.rememberNames(S, 'prog.hu', ['94.199.48.135'])
    expect((await droppedOf(S, { run, now: () => NOW }))![0].names).toEqual(['prog.hu'])
    expect(run).toHaveBeenCalledTimes(1)
  })
})
