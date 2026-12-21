import { describe, it, expect, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setAuditWriterForTests, recordEvent } from '../../../services/audit'
import { auditContext, runWithAuditContext } from '../../../services/audit/context'
import type { AuditEvent, EventInput } from '../../../services/audit/event'
import { verifyAudit } from '../../../services/audit/verify'
import type { AuditWriter } from '../../../services/audit/writer'
import { auditOfCall, recordCall, startExecutorAudit } from '../../../services/executor/audit'
import { createSocketExecutor } from '../../../services/executor/client'
import { drainOnce } from '../../../services/executor/drain'
import { createInProcessExecutor } from '../../../services/executor/inProcess'
import { startExecutorServer, type CallRecord } from '../../../services/executor/server'
import type { Caller } from '../../../services/executor/types'
import { testSocket } from '../../helpers/testSocket'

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

  it('a read is recorded only when refused, with the rule it broke', () => {
    expect(auditOfCall(call('sandboxes.list', 200))).toBeNull()
    expect(auditOfCall(call('sandbox.state', 404, { rule: undefined }))).toMatchObject({ action: 'executor.sandbox.state', outcome: 'failed', status: 404 })
    expect(auditOfCall(call('files.readText', 403, { rule: 'system: tcp may not files.readText', caller: { sub: 'system', role: 'system', via: 'system', task: 'tcp' } }))).toMatchObject({
      outcome: 'denied', channel: 'system', actor: { sub: 'system' }, detail: { rule: 'system: tcp may not files.readText', task: 'tcp' },
    })
  })

  it("the web's request id goes with every call over the socket: the same id in both logs", async () => {
    const calls: CallRecord[] = []
    const path_ = testSocket()
    const server = await startExecutorServer({ path: path_, exec: createInProcessExecutor({ 'sandbox.stop': async () => undefined }), maxUpload: 1, onCall: r => { calls.push(r); recordCall(r) } })
    closers.push(() => server.close())
    const events = webLog()
    const exec = createSocketExecutor({ path: path_ })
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
