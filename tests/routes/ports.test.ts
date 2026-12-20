import { describe, it, expect, vi, beforeEach } from 'vitest'

// GET / PUT /sandboxes/:name/ports: the declared ports of a sandbox without Docker (apps: declared)
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')

let apps: 'labels' | 'declared' = 'declared'
let status = 'running'
vi.mock('../../services/capabilities', () => ({ capabilitiesOf: vi.fn(() => ({ docker: apps === 'labels', apps })) }))
vi.mock('../../services/access', () => ({
  getOwnedSandbox: vi.fn(async (_p: unknown, name: string) => {
    if (name === 'p9m-stranger') throw new Error(`Sandbox not found: ${name}`)
    return { name, owner: 'admin', status }
  }),
}))
const execRun = vi.fn(async (_name: string, _cmd: string[]) => ({ code: 0, stdout: '', stderr: '' }))
vi.mock('../../services/docker', () => ({ execRun: (name: string, cmd: string[]) => execRun(name, cmd) }))
const startSandbox = vi.fn()
vi.mock('../../services/sandbox', () => ({ startSandbox }))
let saved: unknown[] = []
const writePorts = vi.fn((_name: string, ports: unknown[]) => { saved = ports })
vi.mock('../../services/declaredPorts', async importActual => ({
  ...await importActual<typeof import('../../services/declaredPorts')>(),
  readPorts: vi.fn(() => saved),
  writePorts: (name: string, ports: unknown[]) => writePorts(name, ports),
}))
const forgetAppLinks = vi.fn()
const rememberDeclaredAccess = vi.fn()
vi.mock('../../services/appLinks', () => ({ forgetAppLinks: (n: string) => forgetAppLinks(n), rememberDeclaredAccess: (n: string, p: unknown[]) => rememberDeclaredAccess(n, p) }))
const rebuildAccessIndex = vi.fn()
vi.mock('../../services/appAccess/traefik', () => ({ rebuildAccessIndex: () => rebuildAccessIndex() }))

const GET = (await import('../../routes/sandboxes/[name]/ports/GET')).default
const PUT = (await import('../../routes/sandboxes/[name]/ports/PUT')).default

const web = { port: 8080, name: 'web', type: 'http', access: 'public' }
const req = (method: string, body?: unknown, name = 'p9m-vm') => new Request(`http://localhost/sandboxes/${name}/ports`, {
  method, headers: { Authorization: 'Bearer admin-secret', 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
})

beforeEach(() => {
  apps = 'declared'; status = 'running'; saved = []
  execRun.mockClear(); writePorts.mockClear(); forgetAppLinks.mockClear(); startSandbox.mockClear(); rememberDeclaredAccess.mockClear(); rebuildAccessIndex.mockClear()
  execRun.mockImplementation(async () => ({ code: 0, stdout: '', stderr: '' }))
})

describe('PUT /sandboxes/:name/ports', () => {
  // Who may open each app applies at once, asleep too: lowering it closes the address now, not at the next round
  it('applies the new access levels at once, also to a sleeping sandbox and for an empty list', async () => {
    for (const [s, ports] of [['running', [web]], ['exited', [web]], ['exited', []]] as const) {
      status = s; rememberDeclaredAccess.mockClear(); rebuildAccessIndex.mockClear()
      expect((await PUT(req('PUT', { ports }))).status).toBe(200)
      expect(rememberDeclaredAccess).toHaveBeenCalledWith('p9m-vm', ports)
      expect(rebuildAccessIndex).toHaveBeenCalledTimes(1)
    }
  })

  it('saves the list and reloads frpc in the running machine', async () => {
    const res = await PUT(req('PUT', { ports: [web] }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ name: 'p9m-vm', ports: [web], applied: true })
    expect(writePorts).toHaveBeenCalledWith('p9m-vm', [web])
    expect(execRun).toHaveBeenCalledWith('p9m-vm', ['/p9m/bin/frpc', 'reload', '-c', '/run/p9m/frpc.toml'])
    expect(forgetAppLinks).toHaveBeenCalledWith('p9m-vm')
  })
  it('who may open each app applies before the machine answers; of two saves at once, the later one is remembered', async () => {
    let go!: () => void
    const answer = new Promise<void>(r => { go = r })
    execRun.mockImplementation(async () => { await answer; return { code: 0, stdout: '', stderr: '' } })
    const first = PUT(req('PUT', { ports: [web] }))
    await vi.waitFor(() => expect(rememberDeclaredAccess).toHaveBeenCalledWith('p9m-vm', [web]))
    const second = PUT(req('PUT', { ports: [] }))
    await vi.waitFor(() => expect(rebuildAccessIndex).toHaveBeenCalledTimes(2))
    go()
    await Promise.all([first, second])
    expect(rememberDeclaredAccess.mock.lastCall).toEqual(['p9m-vm', []])
    expect(writePorts).toHaveBeenCalledTimes(2)
  })
  it('asleep: saves, does not reload or wake it, applied false', async () => {
    status = 'stopped'
    const res = await PUT(req('PUT', { ports: [web] }))
    expect(await res.json()).toMatchObject({ applied: false })
    expect(writePorts).toHaveBeenCalled()
    expect(execRun).not.toHaveBeenCalled()
    expect(startSandbox).not.toHaveBeenCalled()
  })
  it('a reload that fails: still saved, applied false', async () => {
    execRun.mockImplementation(async () => ({ code: 1, stdout: '', stderr: 'connection refused' }))
    const res = await PUT(req('PUT', { ports: [web] }))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ applied: false })
    expect(writePorts).toHaveBeenCalled()
  })
  it('a bad list: 400 naming the entry, nothing saved', async () => {
    const res = await PUT(req('PUT', { ports: [{ ...web, port: 22 }] }))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/web/)
    expect(writePorts).not.toHaveBeenCalled()
    expect((await PUT(req('PUT', [web]))).status).toBe(400)
  })
  it('a sandbox whose apps come from labels: 409, nothing saved', async () => {
    apps = 'labels'
    const res = await PUT(req('PUT', { ports: [web] }))
    expect(res.status).toBe(409)
    expect((await res.json()).error).toBe("this sandbox's apps come from its containers' labels")
    expect(writePorts).not.toHaveBeenCalled()
  })
  it('a sandbox the caller may not see: 404', async () => {
    expect((await PUT(req('PUT', { ports: [web] }, 'p9m-stranger'))).status).toBe(404)
  })
})

describe('GET /sandboxes/:name/ports', () => {
  it('lists the declared ports', async () => {
    saved = [web]
    const res = await GET(req('GET'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ name: 'p9m-vm', ports: [web] })
  })
  it('a labels sandbox: 409; a stranger\'s: 404', async () => {
    apps = 'labels'
    expect((await GET(req('GET'))).status).toBe(409)
    expect((await GET(req('GET', undefined, 'p9m-stranger'))).status).toBe(404)
  })
})

describe('PUT /sandboxes/:name/ports, the audit log', () => {
  it('50 ports with long names: the counts first, the ports open to everyone before the rest, so none is cut off', async () => {
    const { tempAuditLog } = await import('../helpers/auditLog')
    const log = tempAuditLog()
    try {
      const long = (i: number) => `p${String(i).padStart(2, '0')}${'x'.repeat(60)}`
      const ports = Array.from({ length: 50 }, (_, i) => ({ port: 3000 + i, name: long(i), type: 'http', ...(i === 49 ? { access: 'public' } : {}) }))
      expect((await PUT(req('PUT', { ports }))).status).toBe(200)
      const [ev] = await log.events()
      const text = String(ev.detail?.ports)
      expect(text.startsWith(`1 public, 49 owner: ${long(49)}:3049/http public, ${long(0)}:3000/http owner`)).toBe(true)
    } finally { log.close() }
  })

  it('says what each port was set to, after the check; a refused list says nothing of it', async () => {
    const { tempAuditLog } = await import('../helpers/auditLog')
    const log = tempAuditLog()
    try {
      const ports = [web, { port: 3000, name: 'api', type: 'http', access: 'invited', allow: ['a@x.test', 'b@x.test', '@y.test'] }, { port: 5432, name: 'db', type: 'tcp' }]
      expect((await PUT(req('PUT', { ports }))).status).toBe(200)
      expect((await PUT(req('PUT', { ports: [] }))).status).toBe(200)
      expect((await PUT(req('PUT', { ports: [{ ...web, port: 22 }] }))).status).toBe(400)
      const evs = await log.events()
      expect(evs.map(e => [e.action, e.outcome, e.detail])).toEqual([
        ['sandbox.ports.update', 'ok', { ports: '1 public, 1 invited, 1 owner: web:8080/http public, api:3000/http invited(3), db:5432/tcp owner' }],
        ['sandbox.ports.update', 'ok', { ports: 'none' }],
        ['sandbox.ports.update', 'failed', undefined],
      ])
    } finally { log.close() }
  })
})
