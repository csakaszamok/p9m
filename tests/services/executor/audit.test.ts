import { describe, it, expect, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setAuditWriterForTests, recordEvent } from '../../../services/audit'
import { auditContext, runWithAuditContext } from '../../../services/audit/context'
import type { AuditEvent, EventInput } from '../../../services/audit/event'
import { verifyAudit } from '../../../services/audit/verify'
import type { AuditWriter } from '../../../services/audit/writer'
import { auditOfCall, didNothing, recordCall, startExecutorAudit } from '../../../services/executor/audit'
import { createSocketExecutor } from '../../../services/executor/client'
import { systemCaller } from '../../../services/executor'
import { drainOnce } from '../../../services/executor/drain'
import { createInProcessExecutor, KEEPS_LIST } from '../../../services/executor/inProcess'
import { readOps } from '../../../services/executor/inProcess/reads'
import { startExecutorServer, type CallRecord } from '../../../services/executor/server'
import type { Caller } from '../../../services/executor/types'
import { testProofs } from '../../helpers/proofs'
import { testSocket } from '../../helpers/testSocket'

const { proofs, proofFor } = testProofs()
const ANN: Caller = { sub: 'ann@x.test', role: 'user', via: 'token', tokenId: 'tok1' }
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-exaudit-'))
const closers: Array<() => Promise<void> | void> = []
afterEach(async () => { while (closers.length) await closers.pop()!(); setAuditWriterForTests(null); vi.unstubAllEnvs() })

/** The web's log, in memory */
function webLog() {
  const events: EventInput[] = []
  let seq = 0
  const w: AuditWriter = { record: async e => { events.push(e); return { ...e, v: 1, seq: ++seq, at: '', prev: '', hash: '' } }, head: () => ({ seq, hash: '' }), idle: async () => {} }
  setAuditWriterForTests(w)
  return events
}

let n = 0
const pruned = (): AuditEvent => ({ v: 1, seq: ++n, at: '2026-12-21T00:00:00Z', prev: '', hash: '', action: 'backup.pruned', outcome: 'ok', channel: 'system', actor: { sub: 'system' }, target: { kind: 'sandbox', name: 'p9m-a' } })

describe("an executor call's event", () => {
  const call = (op: string, status: number, more: Partial<CallRecord> = {}): CallRecord => ({ op, caller: ANN, requestId: 'r-1', status, ms: 3, target: 'p9m-a', ...more })

  it('one that changed something: its op, who, what, and the request id the web gave', () => {
    expect(auditOfCall(call('sandbox.stop', 200))).toEqual({
      action: 'executor.sandbox.stop', outcome: 'ok', status: 200, channel: 'api',
      actor: { sub: 'ann@x.test', role: 'user', via: 'token', token_id: 'tok1' }, target: { kind: 'sandbox', name: 'p9m-a' }, request: 'r-1',
    })
  })

  it('a shell in a container: which one, opened and refused', () => {
    expect(auditOfCall(call('inner.shell', 101, { container: 'web' }))).toMatchObject({ action: 'executor.inner.shell', outcome: 'ok', target: { kind: 'sandbox', name: 'p9m-a' }, detail: { container: 'web' } })
    expect(auditOfCall(call('inner.shell', 403, { container: 'web', rule: 'only from a browser session: open a shell' }))).toMatchObject({ outcome: 'denied', detail: { container: 'web', rule: 'only from a browser session: open a shell' } })
  })

  it('keys looked at and none taken out: nothing done; one taken out or added is', () => {
    expect(didNothing('claudeCode.keys', { count: 1, removed: 0 })).toBe(true)
    expect(didNothing('claudeCode.keys', { count: 1, removed: 1 })).toBe(false)
    expect(didNothing('claudeCode.keys', { count: 1, added: true })).toBe(false)
  })

  it('a read is recorded only when refused, with the rule it broke', () => {
    expect(auditOfCall(call('sandboxes.list', 200))).toBeNull()
    expect(auditOfCall(call('sandbox.state', 404, { rule: undefined }))).toMatchObject({ action: 'executor.sandbox.state', outcome: 'failed', status: 404 })
    expect(auditOfCall(call('files.readText', 403, { rule: 'system: tcp may not files.readText', caller: { sub: 'system', role: 'system', via: 'system', task: 'tcp' } }))).toMatchObject({
      outcome: 'denied', channel: 'system', actor: { sub: 'system' }, detail: { rule: 'system: tcp may not files.readText', task: 'tcp' },
    })
  })

  it('the look at the companions of every running sandbox, once a minute: one only when it started some, or failed', async () => {
    const events = webLog()
    let stopped: string[] = []
    const path_ = testSocket()
    const server = await startExecutorServer({ path: path_, exec: createInProcessExecutor({ 'timers.restartCompanions': async () => ({ stopped }) }), maxUpload: 1, proofs, onCall: recordCall })
    closers.push(() => server.close())
    const exec = createSocketExecutor({ path: path_, proofFor })
    const look = () => exec.call(systemCaller('session-watch'), 'timers.restartCompanions', { name: 'p9m-a' })
    for (let i = 0; i < 10; i++) await look()
    expect(events).toEqual([])
    stopped = ['p9m-a-socat']
    await look()
    expect(events).toEqual([expect.objectContaining({ action: 'executor.timers.restartCompanions', outcome: 'ok' })])
    expect(auditOfCall(call('timers.restartCompanions', 500))).toMatchObject({ outcome: 'failed' })
  })

  it('what keeps the container list and is written all the same: only what gives out a secret key, sets or deletes something', () => {
    const written = [...KEEPS_LIST, ...Object.keys(readOps)].filter(op => auditOfCall(call(op, 200)))
    expect(written.sort()).toEqual(['archive.delete', 'egress.ping', 'inner.keys', 'sandbox.generatedKey'])
  })

  it("a sandbox's Docker that does not answer is no event: it is asked every 10 s, and by an open tab every 2 s; a refusal is one", () => {
    for (const op of ['inner.apps', 'inner.containers', 'inner.volumes']) expect([200, 500, 502, 503].map(s => auditOfCall(call(op, s)))).toEqual([null, null, null, null])
    expect(auditOfCall(call('inner.apps', 403, { rule: 'system: wake may not inner.apps' }))).toMatchObject({ outcome: 'denied' })
  })

  it('one refused before it was known who asks: nobody is named, only the rule', () => {
    expect(auditOfCall(call('sandbox.stop', 401, { caller: null, target: undefined, rule: 'proof: expired' }))).toEqual({
      action: 'executor.sandbox.stop', outcome: 'denied', status: 401, channel: 'api', actor: { sub: 'anonymous' }, request: 'r-1', detail: { rule: 'proof: expired' },
    })
  })
  it('many of those are counted, not written one by one: a web that was broken into cannot fill the log', () => {
    const events = webLog()
    for (let i = 0; i < 200; i++) recordCall(call('sandbox.restart', 401, { caller: null, rule: 'proof: missing' }))
    expect(events.length).toBeGreaterThan(0)
    expect(events.length).toBeLessThan(100)
    recordCall(call('sandbox.restart', 200))
    expect(events.at(-1)).toMatchObject({ outcome: 'ok', actor: { sub: 'ann@x.test' } })
  })

  it("the web's request id goes with every call over the socket: the same id in both logs", async () => {
    const calls: CallRecord[] = []
    const path_ = testSocket()
    const server = await startExecutorServer({ path: path_, exec: createInProcessExecutor({ 'sandbox.stop': async () => undefined }), maxUpload: 1, proofs, onCall: r => { calls.push(r); recordCall(r) } })
    closers.push(() => server.close())
    const events = webLog()
    const exec = createSocketExecutor({ path: path_, proofFor })
    const id = await runWithAuditContext({ ip: null, channel: 'api' }, async () => {
      await exec.call(ANN, 'sandbox.stop', { name: 'p9m-a' })
      return auditContext()!.requestId
    })
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(calls[0].requestId).toBe(id)
    expect(events).toEqual([expect.objectContaining({ action: 'executor.sandbox.stop', request: id })])
  })
})

describe("the executor's events in the web's log", () => {
  it('each written event goes into the journal, and is drained once, after two drains and a web restart too', async () => {
    const dir = tmp()
    vi.stubEnv('AUDIT_DIR', path.join(dir, 'executor-audit'))
    const ex = startExecutorAudit({ dir: path.join(dir, 'journal') })
    closers.push(() => ex.stop())
    // The executor's own log, really written: the hook puts it into the journal
    await recordEvent({ action: 'backup.pruned', outcome: 'ok', channel: 'system', actor: { sub: 'system' }, target: { kind: 'sandbox', name: 'p9m-a' }, detail: { snapshots: 2 } })
    expect(ex.journal.head().seq).toBe(1)
    setAuditWriterForTests(null)

    const events = webLog()
    const exec = createInProcessExecutor(ex.ops)
    const cursor = path.join(dir, 'cursor.json')
    expect(await drainOnce(exec, cursor)).toBe(true)
    expect(await drainOnce(exec, cursor)).toBe(false)
    // A web restart: only the cursor file is left
    expect(await drainOnce(exec, cursor)).toBe(false)
    expect(events).toEqual([{ action: 'backup.pruned', outcome: 'ok', channel: 'system', actor: { sub: 'system' }, target: { kind: 'sandbox', name: 'p9m-a' }, detail: { snapshots: 2, executor_seq: 1 } }])
    expect(JSON.parse(fs.readFileSync(cursor, 'utf8'))).toEqual({ boot: ex.journal.boot, seq: 1 })
  })

  it('a new executor start: from the first of its events, none skipped, and the gap said', async () => {
    const dir = tmp()
    const events = webLog()
    const cursor = path.join(dir, 'cursor.json')
    const first = startExecutorAudit({ dir: path.join(dir, 'journal') })
    first.journal.append({ e: pruned() })
    await drainOnce(createInProcessExecutor(first.ops), cursor)
    await first.stop()

    const second = startExecutorAudit({ dir: path.join(dir, 'journal') })
    closers.push(() => second.stop())
    second.journal.append({ e: pruned() })
    second.journal.append({ e: pruned() })
    await drainOnce(createInProcessExecutor(second.ops), cursor)
    expect(events.map(e => e.action)).toEqual(['backup.pruned', 'audit.executor_gap', 'backup.pruned', 'backup.pruned'])
    expect(events.filter(e => e.action === 'backup.pruned').map(e => e.detail?.executor_seq)).toEqual([n - 2, n - 1, n])
  })

  it('more than one drain takes comes in turns, none lost', async () => {
    const dir = tmp()
    const events = webLog()
    const ex = startExecutorAudit({ dir: path.join(dir, 'journal') })
    closers.push(() => ex.stop())
    for (let i = 0; i < 1200; i++) ex.journal.append({ e: pruned() })
    const exec = createInProcessExecutor(ex.ops)
    const cursor = path.join(dir, 'cursor.json')
    while (await drainOnce(exec, cursor)) { /* the next part */ }
    expect(events.length).toBe(1200)
    expect(new Set(events.map(e => e.detail?.executor_seq)).size).toBe(1200)
  })

  it('an admin script reports its work through the executor: channel script', async () => {
    const events = webLog()
    const ex = startExecutorAudit({ dir: path.join(tmp(), 'journal') })
    closers.push(() => ex.stop())
    await ex.ops['audit.event']({ sub: 'admin', role: 'admin', via: 'admin-token' }, { event: { action: 'backup.restore', outcome: 'ok', channel: 'api', actor: { sub: 'admin' } } })
    expect(events).toEqual([expect.objectContaining({ action: 'backup.restore', channel: 'script' })])
  })
})

describe('the log with request ids', () => {
  it('still verifies', async () => {
    const dir = path.join(tmp(), 'audit')
    vi.stubEnv('AUDIT_DIR', dir)
    setAuditWriterForTests(null)
    await recordEvent({ action: 'sandbox.stop', outcome: 'ok', channel: 'api', actor: { sub: 'ann@x.test' }, request: 'r-1' })
    await recordEvent({ action: 'executor.sandbox.stop', outcome: 'ok', channel: 'api', actor: { sub: 'ann@x.test' }, request: 'r-1' })
    setAuditWriterForTests(null)
    const lines = fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    expect(lines.map(l => l.request)).toEqual(['r-1', 'r-1'])
    expect(verifyAudit(dir)).toMatchObject({ ok: true, events: 2 })
  })
})

describe('review #2234: the drain keeps only what was written', () => {
  // A fake executor's drain answer, and a web log that fails the writes failAt names (1-based)
  const answer = (boot: string, from: number, count: number, gap = false) => ({
    boot, seq: from + count - 1, events: Array.from({ length: count }, () => pruned()), seqs: Array.from({ length: count }, (_, i) => from + i), ...(gap ? { gap: true as const } : {}),
  })
  function failingLog(failAt: number[]) {
    const written: EventInput[] = []
    let calls = 0
    setAuditWriterForTests({ record: async e => (failAt.includes(++calls) ? null : (written.push(e), { ...e, v: 1, seq: written.length, at: '', prev: '', hash: '' })), head: () => ({ seq: 0, hash: '' }), idle: async () => {} } as AuditWriter)
    return written
  }
  const fake = (a: unknown) => ({ call: vi.fn(async () => a) }) as never

  it('an event in the middle that could not be written: the cursor stops before it, and it is drained again', async () => {
    const cursor = path.join(tmp(), 'cursor.json')
    fs.writeFileSync(cursor, JSON.stringify({ boot: 'b1', seq: 9 }))
    const written = failingLog([3])
    await expect(drainOnce(fake(answer('b1', 10, 5)), cursor)).rejects.toThrow(/could not write the executor's event 12/)
    expect(written.map(e => e.detail?.executor_seq)).toHaveLength(2)
    expect(JSON.parse(fs.readFileSync(cursor, 'utf8'))).toEqual({ boot: 'b1', seq: 11 })
  })
  it('the mark of a gap that could not be written: nothing moves', async () => {
    const cursor = path.join(tmp(), 'cursor.json')
    fs.writeFileSync(cursor, JSON.stringify({ boot: 'old', seq: 4 }))
    const written = failingLog([1])
    await expect(drainOnce(fake(answer('b2', 1, 3, true)), cursor)).rejects.toThrow(/mark of a gap/)
    expect(written).toEqual([])
    expect(JSON.parse(fs.readFileSync(cursor, 'utf8'))).toEqual({ boot: 'old', seq: 4 })
  })
  it('past a gap that was marked, the first event not written: kept just before it, of the new start (no second mark)', async () => {
    const cursor = path.join(tmp(), 'cursor.json')
    fs.writeFileSync(cursor, JSON.stringify({ boot: 'old', seq: 4 }))
    failingLog([2])
    await expect(drainOnce(fake(answer('b2', 1, 3, true)), cursor)).rejects.toThrow()
    expect(JSON.parse(fs.readFileSync(cursor, 'utf8'))).toEqual({ boot: 'b2', seq: 0 })
  })
  it('with the log off nothing is waited for: the cursor moves', async () => {
    vi.stubEnv('AUDIT_LOG', 'off')
    const cursor = path.join(tmp(), 'cursor.json')
    expect(await drainOnce(fake(answer('b1', 1, 2)), cursor)).toBe(true)
    expect(JSON.parse(fs.readFileSync(cursor, 'utf8'))).toEqual({ boot: 'b1', seq: 2 })
  })
  it('no cursor yet is a first drain; a damaged one is said in the log (with what it was)', async () => {
    const dir = tmp()
    const written = webLog()
    await drainOnce(fake(answer('b1', 1, 1)), path.join(dir, 'none.json'))
    expect(written.map(e => e.action)).toEqual(['backup.pruned'])
    const damaged = path.join(dir, 'damaged.json')
    fs.writeFileSync(damaged, '{"boot":')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await drainOnce(fake(answer('b1', 1, 1)), damaged)
    expect(written.at(-2)).toMatchObject({ action: 'audit.executor_gap', detail: { cursor: 'damaged', boot: 'b1' } })
    expect(JSON.parse(fs.readFileSync(damaged, 'utf8'))).toEqual({ boot: 'b1', seq: 1 })
  })
  it("the drain answer gives each event's journal place, apart from the event's own seq", async () => {
    const dir = tmp()
    vi.stubEnv('AUDIT_DIR', path.join(dir, 'executor-audit'))
    const ex = startExecutorAudit({ dir: path.join(dir, 'journal') })
    closers.push(() => ex.stop())
    for (let i = 0; i < 3; i++) await recordEvent({ action: 'backup.pruned', outcome: 'ok', channel: 'system', actor: { sub: 'system' } })
    const a = await ex.ops['audit.drain']({ sub: 'system', role: 'system', via: 'system', task: 'audit' } as never, { after: { boot: ex.journal.boot, seq: 1 } })
    expect(a.seqs).toEqual([2, 3])
    expect(a.events).toHaveLength(2)
  })
})

describe('review #2234: a new executor start is told the firewall again', () => {
  it('once per start, after its drain; a failure is asked again at the next drain', async () => {
    vi.useFakeTimers()
    try {
      const { startExecutorDrain } = await import('../../../services/executor/drain')
      webLog()
      const cursor = path.join(tmp(), 'cursor.json')
      let boot = 'b1'
      const exec = { call: vi.fn(async () => ({ boot, seq: 0, events: [], seqs: [] })) } as never
      const told: string[] = []
      let fail = false
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const stop = startExecutorDrain(exec, { everyMs: 1000, file: cursor, onBoot: async b => { if (fail) throw new Error('not yet'); told.push(b) } })
      closers.push(stop)
      await vi.advanceTimersByTimeAsync(10)
      await vi.advanceTimersByTimeAsync(3000)
      expect(told).toEqual(['b1'])
      boot = 'b2'; fail = true
      await vi.advanceTimersByTimeAsync(2000)
      expect(told).toEqual(['b1'])
      fail = false
      await vi.advanceTimersByTimeAsync(2000)
      expect(told).toEqual(['b1', 'b2'])
    } finally { vi.useRealTimers() }
  })
})
