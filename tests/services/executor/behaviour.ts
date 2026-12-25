import { describe, it, expect, afterEach } from 'vitest'
import { PassThrough, Duplex } from 'node:stream'
import { addAuditDetail, runAuditCall } from '../../../services/audit/context'
import { checked } from '../../../services/executor/checks'
import { createInProcessExecutor } from '../../../services/executor/inProcess'
import type { Executor, Handler, OpName } from '../../../services/executor/ops'

type Handlers = { [K in OpName]?: Handler<K> }
import type { Caller } from '../../../services/executor/types'
import { HeldError } from '../../../services/hold'
import { LockedError } from '../../../services/lock'

/**
 * One behaviour, two ways to reach it: the executor in this process and over its socket. Both are given the same
 * in-memory host (the handlers below stand in for Docker and the sandbox folders), wrapped in the executor's own checks,
 * so what differs is only the way there: errors, busy flags and streams must come back the same.
 */

export const ANN: Caller = { sub: 'ann@x.test', role: 'user', via: 'session' }
export const BOB: Caller = { sub: 'bob@x.test', role: 'user', via: 'session' }

interface Box { owner: string; status: 'running' | 'exited'; locked?: true; held?: true }

/** A host in memory: its sandboxes, and a create that waits until it is let go */
export function fakeHost() {
  const boxes = new Map<string, Box>()
  const creating = new Set<string>()
  let release: (() => void) | null = null
  const uploads: Array<{ name: string; path: string; data: Buffer }> = []
  const typed: string[] = []
  const gone = (name: string) => new Error(`Sandbox not found: ${name}`)
  const box = (name: string) => { const b = boxes.get(name); if (!b) throw gone(name); return b }

  const ops: Handlers = {
    'sandboxes.list': async () => [...boxes].map(([name, b]) => ({ name, owner: b.owner, status: b.status }) as never),
    'sandbox.state': async (_c, { name }) => boxes.has(name) ? { status: box(name).status } as never : null,
    'sandbox.busy': async (_c, { name }) => creating.has(name) ? { creating: true } : null,
    'sandbox.create': async (_c, { rawName, owner }) => {
      const name = `p9m-${rawName}`
      boxes.set(name, { owner, status: 'exited' })
      creating.add(name)
      await new Promise<void>(r => { release = r })
      creating.delete(name)
      boxes.get(name)!.status = 'running'
      return { name } as never
    },
    'sandbox.start': async (_c, { name }) => {
      const b = box(name)
      if (b.locked) throw new LockedError(name, { by: 'admin', role: 'admin', at: '' } as never)
      if (b.held) throw new HeldError(name, { reason: 'backup', since: '', wasRunning: false, wakeAfter: false })
      if (b.owner === 'full@x.test') throw Object.assign(new Error('2 running sandboxes allowed'), { code: 'LIMIT', refusal: { scope: 'user', limit: 2 } })
      if (b.status === 'running') return { result: 'running' }
      b.status = 'running'
      return { result: 'started', from: 'asleep', ms: 5 }
    },
    'sandbox.stop': async (_c, { name }) => { box(name).status = 'exited' },
    'sandbox.remove': async (_c, { name }) => {
      box(name)
      boxes.delete(name)
      addAuditDetail({ archived: true })
      return { archived: true } as never
    },
  }

  const host = {
    boxes, uploads, typed,
    /** Lets the create waiting go on */
    finishCreate: () => { release?.(); release = null },
    executor(): Executor {
      const inner = createInProcessExecutor(ops)
      inner.shell = async () => {
        const toShell = new PassThrough(), fromShell = new PassThrough()
        toShell.on('data', (c: Buffer) => { typed.push(c.toString()); fromShell.write(`> ${c}`) })
        return { stream: Duplex.from({ writable: toShell, readable: fromShell }), resize: async () => {}, exitCode: async () => 0, kill: async () => { fromShell.end() } }
      }
      inner.download = async (_c, _n, path) => ({ kind: 'file', size: 6, body: (async function* () { yield Buffer.from(`${path}:`); yield Buffer.from('ok') })() })
      inner.upload = async (_c, name, path, data) => { uploads.push({ name, path, data }) }
      return checked(inner, {
        ownerOf: n => boxes.get(n)?.owner ?? null,
        allowedRuntimes: () => ['sysbox'], templates: () => ['starter'],
        hostLimits: async () => ({ cpus: 8, memory: 2 ** 34 }), userMax: () => ({ cpus: 4, memory: 2 ** 33 }),
        mountRoots: () => [],
      })
    },
  }
  return host
}

export type Maker = (host: ReturnType<typeof fakeHost>) => Promise<{ exec: Executor; close(): Promise<void> }>

const until = async (f: () => Promise<boolean>) => { for (let i = 0; i < 200; i++) { if (await f()) return; await new Promise(r => setTimeout(r, 5)) } throw new Error('never') }

export function runBehaviourSuite(label: string, make: Maker): void {
  describe(`the executor's behaviour (${label})`, () => {
    let closing: Array<() => Promise<void>> = []
    afterEach(async () => { for (const c of closing) await c(); closing = [] })
    async function setup() {
      const host = fakeHost()
      const { exec, close } = await make(host)
      closing.push(close)
      return { host, exec }
    }
    const create = (exec: Executor, rawName: string, owner = ANN.sub) =>
      // Only the admin token names one (restore-backups.mjs): these tests need to know the name
      exec.call({ sub: 'admin', role: 'admin', via: 'admin-token' }, 'sandbox.create', { rawName, innerStack: false, owner, ownerKeys: '(signed)' })

    it('create, start, state, stop, remove', async () => {
      const { host, exec } = await setup()
      const made = create(exec, 'a')
      await until(async () => host.boxes.has('p9m-a'))
      host.finishCreate()
      expect(await made).toEqual({ name: 'p9m-a' })
      expect(await exec.call(ANN, 'sandbox.state', { name: 'p9m-a' })).toEqual({ status: 'running' })
      await exec.call(ANN, 'sandbox.stop', { name: 'p9m-a' })
      expect(await exec.call(ANN, 'sandbox.state', { name: 'p9m-a' })).toEqual({ status: 'exited' })
      expect(await exec.call(ANN, 'sandbox.start', { name: 'p9m-a' })).toEqual({ result: 'started', from: 'asleep', ms: 5 })
      const scratch = { detail: {} as Record<string, unknown> }
      await runAuditCall(scratch, () => exec.call(ANN, 'sandbox.remove', { name: 'p9m-a', archive: true }))
      expect(scratch.detail).toEqual({ archived: true })
      expect(host.boxes.has('p9m-a')).toBe(false)
    })

    it('while a create runs, the same executor says it is being created', async () => {
      const { host, exec } = await setup()
      const made = create(exec, 'b')
      await until(async () => (await exec.call(ANN, 'sandbox.busy', { name: 'p9m-b' }).catch(() => null))?.creating === true)
      host.finishCreate()
      await made
      expect(await exec.call(ANN, 'sandbox.busy', { name: 'p9m-b' })).toBeNull()
    })

    it('a locked, a held, an over-quota and someone else\'s: refused as the routes expect', async () => {
      const { host, exec } = await setup()
      host.boxes.set('p9m-l', { owner: ANN.sub, status: 'exited', locked: true })
      host.boxes.set('p9m-h', { owner: ANN.sub, status: 'exited', held: true })
      host.boxes.set('p9m-q', { owner: 'full@x.test', status: 'exited' })
      host.boxes.set('p9m-o', { owner: BOB.sub, status: 'exited' })
      const locked = await exec.call(ANN, 'sandbox.start', { name: 'p9m-l' }).catch(e => e)
      expect(locked).toBeInstanceOf(LockedError)
      expect(locked).toMatchObject({ code: 'LOCKED', message: 'p9m-l is locked by an admin: only an admin unlocks it in Purgatorium' })
      const held = await exec.call(ANN, 'sandbox.start', { name: 'p9m-h' }).catch(e => e)
      expect(held).toBeInstanceOf(HeldError)
      expect(held.code).toBe('HELD')
      const full = await exec.call({ sub: 'full@x.test', role: 'user', via: 'session' }, 'sandbox.start', { name: 'p9m-q' }).catch(e => e)
      expect(full).toMatchObject({ code: 'LIMIT', refusal: { scope: 'user', limit: 2 }, message: '2 running sandboxes allowed' })
      const other = await exec.call(ANN, 'sandbox.start', { name: 'p9m-o' }).catch(e => e)
      expect(other.message).toMatch(/^Sandbox not found: /)
      // Of its shape, or not at all
      const shape = await exec.call(ANN, 'sandbox.stop', { name: 'p9m-l', x: 1 } as never).catch(e => e)
      expect(shape).toMatchObject({ status: 400, rule: 'args: an unknown key' })
    })

    it('a list has only what the caller reaches', async () => {
      const { host, exec } = await setup()
      host.boxes.set('p9m-a', { owner: ANN.sub, status: 'running' })
      host.boxes.set('p9m-o', { owner: BOB.sub, status: 'running' })
      expect((await exec.call(ANN, 'sandboxes.list', {})).map(s => s.name)).toEqual(['p9m-a'])
      expect((await exec.call(BOB, 'sandboxes.list', {})).map(s => s.name)).toEqual(['p9m-o'])
    })

    it('a terminal, a download and an upload carry the same bytes', async () => {
      const { host, exec } = await setup()
      host.boxes.set('p9m-a', { owner: ANN.sub, status: 'running' })
      const sh = await exec.shell(ANN, 'p9m-a', { cols: 80, rows: 24 })
      const echoed = new Promise<string>(r => { let b = ''; sh.stream.on('data', (c: Buffer) => { b += c; if (b.includes('\n')) r(b) }) })
      sh.stream.write('ls\n')
      expect(await echoed).toBe('> ls\n')
      expect(host.typed).toEqual(['ls\n'])
      await sh.kill()

      const d = await exec.download(ANN, 'p9m-a', '/root/f')
      const parts: Buffer[] = []
      for await (const c of d.body) parts.push(Buffer.from(c))
      expect([d.kind, d.size, Buffer.concat(parts).toString()]).toEqual(['file', 6, '/root/f:ok'])

      await exec.upload(ANN, 'p9m-a', '/root/u', Buffer.from([0, 1, 2, 255]))
      expect(host.uploads).toEqual([{ name: 'p9m-a', path: '/root/u', data: Buffer.from([0, 1, 2, 255]) }])
      await expect(exec.shell(BOB, 'p9m-a', { cols: 80, rows: 24 })).rejects.toThrow(/^Sandbox not found: /)
    })
  })
}
