import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const recordEvent = vi.fn(), auditOn = vi.fn(() => true)
vi.mock('../../../services/audit/index', () => ({ recordEvent, auditOn }))

const { _resetAsked, consoleYaml, syncConsoleTls } = await import('../../../services/consoleTls')
const { invitationUrl, projectCommands } = await import('../../../services/invite/link')
const { setLoginForTests } = await import('../../../services/login/index')

const CA = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n'
const USE = { id: '4'.repeat(32), owner: 'ann@x.test', name: 'phone', sandbox: null, program: false, expires_at: '2028-01-01T00:00:00.000Z', address: '203.0.113.9', at: '2027-01-01T00:00:00.000Z' }
let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invite-report-'))
  vi.stubEnv('TRAEFIK_DYNAMIC_DIR', dir); vi.stubEnv('HOST_DOMAIN', 'x.test'); vi.stubEnv('PUBLIC_URL', 'https://p9m.x.test'); vi.stubEnv('USER_HOST', 'sbx.x.test')
  _resetAsked(); recordEvent.mockReset(); auditOn.mockReturnValue(true)
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); setLoginForTests(null); _resetAsked() })

/** p9m-login with this to be written down */
function service(uses: Array<typeof USE>) {
  const told: string[][] = []
  setLoginForTests({ call: async (op: string, args: { ids: string[] }) => {
    if (op === 'invitations.uses') return uses
    if (op === 'invitations.reported') { told.push(args.ids); uses = uses.filter(u => !args.ids.includes(u.id)); return null }
    return { required: true, strict: true, marked: true, ca: CA, inviting: uses.length > 0, uses: uses.length }
  } } as never)
  return told
}

describe('what a link gave at p9m-invite', () => {
  it('goes into the audit log as the console\'s own does, with the visitor\'s address, and is forgotten then', async () => {
    recordEvent.mockResolvedValue({ seq: 1 })
    const told = service([USE])
    await syncConsoleTls()
    expect(recordEvent.mock.calls).toEqual([[{ action: 'certificate.create', outcome: 'ok', status: 201, channel: 'api', ip: '203.0.113.9', actor: { sub: 'ann@x.test', role: 'user', via: 'one-time' },
      target: { kind: 'certificate', name: USE.id, owner: 'ann@x.test' }, detail: { name: 'phone', expires_at: USE.expires_at, invitation: true, used_at: USE.at } }]])
    expect(told).toEqual([[USE.id]])
    await syncConsoleTls()
    expect(recordEvent).toHaveBeenCalledTimes(1)
  })
  it('a token given with it is in the log too; both again when only one could be written', async () => {
    const project = { ...USE, name: 'project 2027-01-01', sandbox: 'p9m-shop', program: true, token: { id: 'ab12', expires_at: '2027-04-01T00:00:00.000Z' } } as unknown as typeof USE
    recordEvent.mockResolvedValueOnce({ seq: 1 }).mockResolvedValueOnce(null).mockResolvedValue({ seq: 2 })
    const told = service([project])
    await syncConsoleTls()
    expect(told).toEqual([])
    await syncConsoleTls()
    expect(told).toEqual([[USE.id]])
    expect(recordEvent.mock.calls.map(c => c[0].action)).toEqual(['certificate.create', 'token.create', 'certificate.create', 'token.create'])
    expect(recordEvent.mock.calls[1][0]).toMatchObject({ ip: '203.0.113.9', target: { kind: 'token', name: 'ab12', owner: 'ann@x.test' }, detail: { name: 'project 2027-01-01', scope: 'p9m-shop', expires_at: '2027-04-01T00:00:00.000Z' } })
  })
  it('one that could not be written stays; with the log off none does', async () => {
    recordEvent.mockResolvedValueOnce({ seq: 1 }).mockResolvedValue(null)
    const other = { ...USE, id: '5'.repeat(32), sandbox: 'p9m-shop', program: true } as unknown as typeof USE
    const told = service([USE, other])
    await syncConsoleTls()
    expect(told).toEqual([[USE.id]])
    expect(recordEvent.mock.calls[1][0].detail).toMatchObject({ sandbox: 'p9m-shop', program: true })
    auditOn.mockReturnValue(false)
    await syncConsoleTls()
    expect(told).toEqual([[USE.id], [other.id]])
  })
})

describe("a project's commands", () => {
  it('ask at the invitations\' address, with the code in the body, and pipe in a shell that keeps bytes', () => {
    const code = 'c'.repeat(43), get = `curl -sSf -d code=${code} https://invite.x.test/project | tar -xf -`
    expect(projectCommands(code)).toEqual({ command: get, windows: `cmd /c "${get}"` })
  })
})

describe("a link's address", () => {
  const code = 'c'.repeat(43)
  it.each([[false, 'https://sbx.x.test'], [true, 'https://sbx.x.test'], ['strict' as const, 'https://invite.x.test']])('with the switch %s', (mode, at) => {
    fs.writeFileSync(path.join(dir, 'console.yml'), consoleYaml(CA, mode))
    expect(invitationUrl('ann@x.test', code)).toBe(`${at}/invite#${code}`)
  })
  it('the admin\'s, and another port', () => {
    fs.writeFileSync(path.join(dir, 'console.yml'), consoleYaml(CA, false))
    expect(invitationUrl('admin', code)).toBe(`https://p9m.x.test/invite#${code}`)
    fs.writeFileSync(path.join(dir, 'console.yml'), consoleYaml(CA, 'strict'))
    vi.stubEnv('HTTPS_PORT', '8443')
    expect(invitationUrl('admin', code)).toBe(`https://invite.x.test:8443/invite#${code}`)
  })
})
