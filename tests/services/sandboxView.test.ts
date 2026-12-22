import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sandboxMeta } from '../helpers/sandboxMeta'
import { createInProcessExecutor } from '../../services/executor/inProcess'
import { setExecutorForTests } from '../../services/executor'
import type { SandboxMeta, SandboxState } from '../../services/executor/types'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-view-')).replace(/\\/g, '/')
vi.mock('../../services/sandboxPaths', async orig => ({ ...(await orig<typeof import('../../services/sandboxPaths')>()), sandboxDir: (n: string) => `${root}/${n}`, sandboxParent: () => root }))
vi.mock('../../services/appLinks', async orig => ({ ...(await orig<typeof import('../../services/appLinks')>()), appLinksForView: vi.fn(async (n: string) => ({ links: [{ url: `${n}-web.lvh.me`, service: 'web', port: 80 }], stale: false })), rememberedApps: () => [{ url: 'old-web.lvh.me', service: 'web', port: 80 }] }))
const creating = new Set<string>()
const { getSandbox, justStarted, listSandboxes, listSandboxStates, markStarted, STARTING_MS } = await import('../../services/sandboxView')

const admin = { sub: 'admin', role: 'admin', via: 'admin-token' } as const
let metas: SandboxMeta[] = []
let states: Record<string, Partial<SandboxState>> = {}
const asked = vi.fn()
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
const put = (name: string, files: Record<string, string>) => { for (const [f, text] of Object.entries(files)) { const p = `${root}/${name}/${f}`; fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text) } }

beforeEach(() => {
  metas = []; states = {}; creating.clear(); asked.mockClear()
  setExecutorForTests(createInProcessExecutor({
    'sandboxes.list': async (caller, { name }) => { asked(caller); return metas.filter(m => name === undefined || m.name === name).map(m => ({ ...m, busy: { wokenAt: 1, ...(creating.has(m.name) ? { creating: true as const } : {}) } })) },
    'sandbox.state': async (_c, { name }) => (states[name] ? { name, status: 'running', ...states[name] } as SandboxState : null),
  }))
})
afterEach(() => setExecutorForTests(null))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

describe('getSandbox', () => {
  it('a running one: its containers as the executor says, its apps, certificates, extras and how long its create took', async () => {
    const meta = sandboxMeta({ name: 'p9m-a', status: 'running' })
    metas = [meta]; states = { 'p9m-a': { startedAt: ago(STARTING_MS + 1000) } }
    put('p9m-a', { 'frps.toml': '', 'extras.json': '{"password":"x"}', 'created-in': '4200\n', 'certs/server/ca.pem': 'CA', 'certs/client/cert.pem': 'CERT', 'certs/client/key.pem': 'KEY' })
    expect(await getSandbox(admin, 'p9m-a')).toEqual({ ...meta, ca_cert: 'CA', client_cert: 'CERT', client_key: 'KEY', tunnel_urls: ['p9m-a-web.lvh.me'], extras: { password: 'x' }, created_in_ms: 4200 })
    expect(asked).toHaveBeenCalledWith(admin)
  })
  it('one that does not run: the apps it last had; its missing files are empty', async () => {
    metas = [sandboxMeta({ name: 'p9m-s', status: 'exited' })]
    put('p9m-s', { 'frps.toml': '' })
    expect(await getSandbox(admin, 'p9m-s')).toMatchObject({ status: 'exited', tunnel_urls: ['old-web.lvh.me'], app_services: { 'old-web.lvh.me': 'web' }, ca_cert: '', extras: {} })
  })
  // Root in a sandbox made before 0.12.22 could write its certs folder: what it left there may be a link to one of
  // Purgatorium's own files (its environment holds ADMIN_TOKEN). Making a link needs a privilege on Windows
  it.runIf(process.platform !== 'win32')('a certificate, or its folder, that is a link is not followed', async () => {
    const own = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-own-'))
    fs.writeFileSync(`${own}/key.pem`, 'ADMIN_TOKEN=x')
    metas = [sandboxMeta({ name: 'p9m-l', status: 'exited' }), sandboxMeta({ name: 'p9m-d', status: 'exited' }), sandboxMeta({ name: 'p9m-e', status: 'exited' })]
    put('p9m-l', { 'certs/server/ca.pem': 'CA', 'certs/client/cert.pem': 'CERT' })
    fs.symlinkSync(`${own}/key.pem`, `${root}/p9m-l/certs/client/key.pem`)
    expect(await getSandbox(admin, 'p9m-l')).toMatchObject({ ca_cert: 'CA', client_cert: 'CERT', client_key: '' })
    put('p9m-d', { 'certs/server/ca.pem': 'CA' })
    fs.symlinkSync(own, `${root}/p9m-d/certs/client`)
    expect(await getSandbox(admin, 'p9m-d')).toMatchObject({ ca_cert: 'CA', client_key: '' })
    put('p9m-e', { 'certs/server/ca.pem': 'CA', 'certs/client/cert.pem': 'CERT' })
    fs.symlinkSync('/proc/self/environ', `${root}/p9m-e/certs/client/key.pem`)
    expect((await getSandbox(admin, 'p9m-e')).client_key).toBe('')
    fs.rmSync(own, { recursive: true, force: true })
  })
  it('an unknown one is not found', async () => { await expect(getSandbox(admin, 'p9m-no')).rejects.toThrow('Sandbox not found: p9m-no') })
})

describe('the lists', () => {
  it('starting only where running, started lately, and its apps have not all answered since', async () => {
    const lately = ago(5000)
    metas = ['p9m-new', 'p9m-up', 'p9m-old'].map(name => sandboxMeta({ name, status: 'running' }))
    metas.push(sandboxMeta({ name: 'p9m-off', status: 'exited' }))
    states = { 'p9m-new': { startedAt: lately }, 'p9m-up': { startedAt: lately }, 'p9m-old': { startedAt: ago(STARTING_MS + 1000) }, 'p9m-off': { startedAt: lately } }
    for (const m of metas) put(m.name, { 'frps.toml': '' })
    markStarted('p9m-up', lately)
    expect((await listSandboxes(admin)).map(s => [s.name, s.starting])).toEqual([['p9m-new', true], ['p9m-up', undefined], ['p9m-old', undefined], ['p9m-off', undefined]])
    // Started again: starting again
    expect(justStarted({ name: 'p9m-up', status: 'running', startedAt: ago(1000) } as SandboxState)).toBe(true)
    expect(justStarted(null)).toBe(false)
  })
  it('only those let through are asked for their apps; one being created says so', async () => {
    const { appLinksForView } = await import('../../services/appLinks')
    vi.mocked(appLinksForView).mockClear()
    metas = [sandboxMeta({ name: 'p9m-a', status: 'running' }), sandboxMeta({ name: 'p9m-b', status: 'running' })]
    put('p9m-a', { 'frps.toml': '' }); put('p9m-b', { 'frps.toml': '' })
    creating.add('p9m-b')
    expect((await listSandboxes(admin, m => m.name === 'p9m-b')).map(s => [s.name, s.status])).toEqual([['p9m-b', 'creating']])
    expect(vi.mocked(appLinksForView).mock.calls).toEqual([['p9m-b']])
    expect((await listSandboxStates(admin)).map(s => s.status)).toEqual(['running', 'creating'])
    // What is being done with it is the web's to read, not part of an answer
    for (const s of [...await listSandboxStates(admin), ...await listSandboxes(admin)]) expect(s).not.toHaveProperty('busy')
  })
})
