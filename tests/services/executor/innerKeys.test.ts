import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { checked, SYSTEM_OPS } from '../../../services/executor/checks'
import { createSocketExecutor } from '../../../services/executor/client'
import { auditOfCall } from '../../../services/executor/audit'
import { createInProcessExecutor } from '../../../services/executor/inProcess'
import { systemCaller } from '../../../services/executor/index'
import { useProofs } from '../../../services/executor/proof'
import { newBox } from '../../../services/login/box'
import type { DockerPass } from '../../../services/login/seal'
import { startExecutorServer, type CallRecord } from '../../../services/executor/server'
import type { Caller, SystemTask } from '../../../services/executor/types'
import { NO_DOCKER } from '../../../services/noDocker'
import { forgetSandboxDir } from '../../../services/sandboxPaths'
import { testProofs } from '../../helpers/proofs'
import { testSocket } from '../../helpers/testSocket'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inner-keys-'))
const ANN: Caller = { sub: 'ann@x.test', role: 'user', via: 'session' }
const token = (more: object): Caller => ({ sub: 'ann@x.test', role: 'user', via: 'token', ...more })
const TEXTS = { ca_cert: 'CA\n', client_cert: 'CERT\n', client_key: 'KEY\n' }
const { proofs, prove, passOf, proofFor } = testProofs()
const closers: Array<() => unknown> = []

function sandbox(name: string, docker = true): string {
  const dir = path.join(root, 'ann@x.test', name)
  fs.mkdirSync(path.join(dir, 'certs/client'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), `services:\n  sandbox:\n    labels:\n      p9m.owner: "ann@x.test"\n      p9m.docker: "${docker}"\n      p9m.apps: "${docker ? 'labels' : 'declared'}"\n`)
  for (const [f, v] of [['ca.pem', 'CA\n'], ['cert.pem', 'CERT\n'], ['key.pem', 'KEY\n']]) fs.writeFileSync(path.join(dir, 'certs/client', f), v)
  forgetSandboxDir()
  return dir
}

/** The whole way: the web's client, the socket, the proof, the checks, the handler */
async function theWay(sent: (c: Caller) => Promise<string> = proofFor as never) {
  const socket = testSocket(), calls: CallRecord[] = []
  const server = await startExecutorServer({ path: socket, exec: checked(createInProcessExecutor()), proofs, maxUpload: 1000, onCall: c => calls.push(c) })
  closers.push(() => server.close())
  const exec = createSocketExecutor({ path: socket, proofFor: sent as never })
  return { calls, exec, keys: (c: Caller, name = 'p9m-shop') => exec.call(c, 'inner.keys', { name }) }
}

// Here, after tests/setup.ts has set those of its own login service
beforeAll(() => { vi.stubEnv('SANDBOXES_DIR', root); useProofs(proofs) })
afterEach(async () => { for (const c of closers.splice(0)) await c() })
afterAll(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }) })

describe('dockerKeys.forGateway', () => {
  const its = { sub: 'ann@x.test', role: 'user', program: 'p9m-shop' } as const
  const box = newBox(), as = (by: object, to = box.to) => passOf({ to, ...by } as DockerPass)
  it("by p9m-login's word alone: the owner's certificate, an admin's, or one of a program in that sandbox; sealed to the gateway", async () => {
    sandbox('p9m-shop')
    sandbox('p9m-plain', false)
    const { exec, calls } = await theWay()
    const ask = (pass: string, name = 'p9m-shop', c: Caller = systemCaller('tcp')) => exec.call(c, 'dockerKeys.forGateway', { name, pass })
    for (const by of [{ sub: 'ann@x.test', role: 'user' }, { sub: 'Ann@X.test', role: 'user' }, { sub: 'admin', role: 'admin' }, { ...its, sub: 'Ann@X.test' }]) {
      const answer = await ask(as(by))
      expect(JSON.parse(box.open(answer!.sealed, 'p9m-shop')), JSON.stringify(by)).toEqual({ ca: 'CA\n', cert: 'CERT\n', key: 'KEY\n' })
      expect(JSON.stringify(answer)).not.toMatch(/KEY|CERT/)
    }
    // One for a program in it, but not its owner's: a web that was broken into can have such a one made
    for (const by of [{ sub: 'bob@x.test', role: 'user' }, { ...its, program: 'p9m-other' }, { ...its, sub: 'bob@x.test' }, { ...its, sub: 'admin', role: 'admin' }]) expect(await ask(as(by)), JSON.stringify(by)).toBeNull()
    expect(await ask(as({ sub: 'admin', role: 'admin' }), 'p9m-plain')).toBeNull()
    expect(await ask(as({ sub: 'admin', role: 'admin' }), 'p9m-none')).toBeNull()
    // Nobody's word but p9m-login's, for this, now
    for (const bad of [prove({ sub: 'admin', role: 'admin', via: 'admin-token' }), as(its).replace('p9m-shop', 'p9m-xxxx'), passOf({ to: box.to, ...its }, Date.now() - 61_000), 'x']) {
      await expect(ask(bad), bad).rejects.toMatchObject({ status: 403 })
    }
    // And no user's call, whoever it is
    for (const c of [ANN, { sub: 'admin', role: 'admin', via: 'admin-token' }] as Caller[]) await expect(ask(as(its), 'p9m-shop', c)).rejects.toMatchObject({ status: 403 })
    for (const task of (Object.keys(SYSTEM_OPS) as SystemTask[]).filter(t => t !== 'tcp')) await expect(ask(as(its), 'p9m-shop', systemCaller(task)), task).rejects.toMatchObject({ status: 403 })
    expect(JSON.stringify(calls)).not.toMatch(/KEY|CERT/)
  })
})

describe('inner.keys', () => {
  it('owner and admin yes; another user, a system task, an old proof no', async () => {
    sandbox('p9m-shop')
    const { keys, calls } = await theWay()
    for (const c of [ANN, { sub: 'admin', role: 'admin', via: 'admin-token' }, token({ tokenId: 't1' }), token({ sandbox: 'p9m-shop' }), token({ tokenId: 't2', creator: ['p9m-shop'] })] as Caller[]) {
      expect(await keys(c)).toEqual(TEXTS)
    }
    for (const c of [{ sub: 'bob@x.test', role: 'user', via: 'session' }, token({ sandbox: 'p9m-other' }), token({ tokenId: 't2', creator: ['p9m-other'] })] as Caller[]) {
      await expect(keys(c)).rejects.toThrow('Sandbox not found: p9m-shop')
    }
    for (const task of Object.keys(SYSTEM_OPS) as SystemTask[]) await expect(keys(systemCaller(task)), task).rejects.toMatchObject({ status: 403 })
    // Each is in the audit log, given or refused, and none has a text of a key
    expect(calls.map(c => auditOfCall(c))).not.toContain(null)
    expect(calls.filter(c => c.status === 200).map(c => auditOfCall(c))).toEqual(Array(5).fill(expect.objectContaining({ action: 'executor.inner.keys', target: { kind: 'sandbox', name: 'p9m-shop' } })))
    expect(JSON.stringify(calls)).not.toMatch(/KEY|CERT/)

    const old = await theWay(async c => prove(c, Date.now() - 61_000))
    await expect(old.keys(ANN)).rejects.toThrow()
    expect(old.calls.map(c => [c.op, c.status])).toContainEqual(['inner.keys', 401])
    expect(old.calls.every(c => c.status === 401)).toBe(true)
  })

  it('a sandbox without Docker has none; a file that is not there is an empty text', async () => {
    sandbox('p9m-vm', false)
    fs.rmSync(path.join(sandbox('p9m-half'), 'certs/client/key.pem'))
    const { keys } = await theWay()
    await expect(keys(ANN, 'p9m-vm')).rejects.toThrow(NO_DOCKER)
    expect(await keys(ANN, 'p9m-half')).toEqual({ ...TEXTS, client_key: '' })
  })

  // Root in a sandbox made before 0.12.22 could write its certs folder: a link left there leads to a file of the executor's
  it.runIf(process.platform !== 'win32')('a file, or its folder, that is a link is not followed', async () => {
    const own = path.join(root, 'own')
    fs.mkdirSync(own, { recursive: true })
    for (const f of ['ca.pem', 'cert.pem', 'key.pem']) fs.writeFileSync(path.join(own, f), 'SECRET')
    const a = path.join(sandbox('p9m-link'), 'certs/client'), b = path.join(sandbox('p9m-dir'), 'certs/client')
    fs.rmSync(`${a}/key.pem`)
    fs.symlinkSync(`${own}/key.pem`, `${a}/key.pem`)
    fs.rmSync(b, { recursive: true })
    fs.symlinkSync(own, b)
    const { keys } = await theWay()
    expect(await keys(ANN, 'p9m-link')).toEqual({ ...TEXTS, client_key: '' })
    expect(await keys(ANN, 'p9m-dir')).toEqual({ ca_cert: '', client_cert: '', client_key: '' })
  })
})
