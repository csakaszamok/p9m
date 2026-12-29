import { describe, it, expect } from 'vitest'
import { createRequire } from 'module'
const P = createRequire(import.meta.url)('../../ui/panel.js')

const short = (n: string) => n.replace(/^p9m-/, '')
const GB = 1024 ** 3
const list = [
  { name: 'p9m-app10', owner: 'b@x', status: 'exited', created_at: '2026-10-04 13:02:34.871 +0000 UTC', disk: { used: 0.9 * GB, limit: 5 * GB }, deep_sleep_at: '2026-12-20T00:00:00Z' },
  { name: 'p9m-App2', owner: 'admin', status: 'running', created_at: '2026-11-04 13:02:34.871 +0000 UTC', disk: { used: 2 * GB, limit: 5 * GB }, stops_at: '2026-12-16T11:00:00Z', usage: { cpu: 1, memory: 1 }, limits: { cpus: 4 } },
  { name: 'p9m-zoo', owner: 'a@x', status: 'running', created_at: '2026-09-04 13:02:34.871 +0000 UTC', disk: { used: null, limit: 5 * GB }, idle_timeout: 'off', usage: { cpu: 1, memory: 1 }, limits: { cpus: 2 } },
  { name: 'p9m-bar', owner: 'a@x', status: 'deep_sleep', created_at: '', disk: null },
]
const cols = P.sandboxColumns('all', short)
const by = (key: string, desc = false) => P.sortRows(list, cols, { key, desc }).map((s: { name: string }) => short(s.name))

describe('sortRows', () => {
  it('no sort, or a column the table does not have: the order it came in', () => {
    expect(P.sortRows(list, cols, null)).toEqual(list)
    expect(by('Nope')).toEqual(['app10', 'App2', 'zoo', 'bar'])
  })
  it('names: case ignored, numbers by value; the list it got stays as it was', () => {
    const before = [...list]
    expect(by('Name')).toEqual(['App2', 'app10', 'bar', 'zoo'])
    expect(by('Name', true)).toEqual(['zoo', 'bar', 'app10', 'App2'])
    expect(list).toEqual(before)
  })
  it('sizes by value; those without one last both ways', () => {
    expect(by('Disk', true)).toEqual(['App2', 'app10', 'zoo', 'bar'])
    expect(by('Disk')).toEqual(['app10', 'App2', 'zoo', 'bar'])
  })
  it('times, status, CPU by its share of the limit', () => {
    expect(by('Created', true)).toEqual(['App2', 'app10', 'zoo', 'bar'])
    expect(by('Status')).toEqual(['App2', 'zoo', 'app10', 'bar'])
    expect(by('CPU · Mem', true).slice(0, 2)).toEqual(['zoo', 'App2'])
    // never comes after every time, before those without one
    expect(by('Sleeps in')).toEqual(['App2', 'zoo', 'app10', 'bar'])
  })
  it('equal ones keep their order', () => {
    expect(by('Owner')).toEqual(['zoo', 'bar', 'App2', 'app10'])
  })
})

describe('nextSort', () => {
  it("the column's own direction, then the other, then the table's own order; another column starts anew", () => {
    const one = P.nextSort(null, 'Disk', true)
    expect(one).toEqual({ key: 'Disk', desc: true })
    const two = P.nextSort(one, 'Disk', true)
    expect(two).toEqual({ key: 'Disk', desc: false })
    expect(P.nextSort(two, 'Disk', true)).toBeNull()
    expect(P.nextSort(one, 'Name', false)).toEqual({ key: 'Name', desc: false })
  })
})

describe('headRow', () => {
  it('a button for each column that sorts, aria-sort on the sorted one only', () => {
    const html = P.headRow('tokens', P.tokenColumns(true, short), { key: 'Created', desc: true })
    expect(html.match(/aria-sort=/g)).toHaveLength(1)
    expect(html).toContain('<th aria-sort="descending"><button type="button" class="sort" data-sort="tokens" data-sort-key="Created" data-sort-desc>Created</button></th>')
    expect(html).toContain('<th>Token</th>')
  })
})

describe('the tables of the Overview, tokens and SSH keys', () => {
  it('the Overview sorts each table by its own sort', () => {
    const sum = { archived: 0, server_limit: null, server_used: 1, by_owner: [{ owner: 'a@x', quota: 3, archived: 0 }, { owner: 'b@x', quota: 3, archived: 2 }], resources: null, backups: { upkeep: null } }
    const html = P.overviewHtml(sum, list, { isAdmin: true, shortName: short, sorts: { 'ov-owners': { key: 'Archived', desc: true }, 'ov-backups': { key: 'Sandbox', desc: true } } })
    expect(html.indexOf('owner=b%40x')).toBeGreaterThan(-1)
    expect(html.indexOf('owner=b%40x')).toBeLessThan(html.indexOf('owner=a%40x'))
    expect([...html.matchAll(/<tr><td>(\w+)<\/td>/g)].map(m => m[1])).toEqual(['zoo', 'bar', 'app10', 'App2'])
  })
  it('tokens: the soonest to expire first, those that never do last', () => {
    const tokens = [{ name: 'a', expires_at: null }, { name: 'b', expires_at: '2027-01-02T00:00:00Z' }, { name: 'c', expires_at: '2026-12-20T00:00:00Z' }]
    expect(P.sortRows(tokens, P.tokenColumns(false, short), { key: 'Expires', desc: false }).map((t: { name: string }) => t.name)).toEqual(['c', 'b', 'a'])
  })
  it('certificates: one setting of three levels, the one it stands at chosen, in the same order at each', () => {
    const at = (s: object) => P.certificateLevels({ shown: true, ...s }).map((l: { value: string; on: boolean }) => l.on ? `[${l.value}]` : l.value).join(' ')
    expect(at({ required: false, strict: false })).toBe('[off] ask strict')
    expect(at({ required: true, strict: false })).toBe('off [ask] strict')
    expect(at({ required: true, strict: true })).toBe('off ask [strict]')
    expect(P.certificateLevels({ required: false, strict: false, shown: true }).map((l: { set: object }) => l.set)).toEqual([{ required: false }, { required: true, strict: false }, { required: true, strict: true }])
  })
  it('certificates: which levels are grey: from a browser that shows no certificate all but off, and strict until everyone is asked', () => {
    const grey = (s: object) => P.certificateLevels(s).filter((l: { grey: boolean }) => l.grey).map((l: { value: string }) => l.value)
    expect(grey({ required: false, strict: false, shown: false })).toEqual(['ask', 'strict'])
    expect(grey({ required: false, strict: false, shown: true })).toEqual(['strict'])
    expect(grey({ required: true, strict: false, shown: true })).toEqual([])
    expect(grey({ required: true, strict: true, shown: true })).toEqual([])
    // The level it stands at is never grey: it is what the page says
    expect(grey({ required: true, strict: false, shown: false })).toEqual(['strict'])
    expect(grey({ required: true, strict: true, shown: false })).toEqual(['ask'])
    // And why, in words
    expect(P.certificateNote({ required: false, strict: false, shown: false })).toContain('would lock you out')
    expect(P.certificateNote({ required: false, strict: false, shown: true })).toContain('once everyone is asked')
    expect(P.certificateNote({ required: true, strict: false, shown: true })).toBe('')
    expect(P.certificateNote({ required: true, strict: true, shown: true })).toBe('')
  })
  it('certificates: the question before each level says what stops, and what opens again on the way back', () => {
    const [off, ask, strict] = P.certificateLevels({ required: true, strict: false, shown: true })
    expect(strict.ask).toContain('docker compose exec p9m-executor node /app/scripts/certificates.mjs off')
    for (const what of ['SSH into the sandboxes', '-docker', '-tcp', 'webhooks']) expect(strict.ask).toContain(what)
    expect(off.ask).toContain('is then enough to sign in')
    expect(ask.text).toContain('The sign-in page still answers anyone')
    expect(strict.text).toContain('not even a sign-in page answers')
    const to = (s: object) => P.certificateLevels({ shown: true, ...s })[1].ask
    expect(to({ required: false, strict: false })).toContain('is out at once')
    expect(to({ required: true, strict: true })).toContain('as far as the sign-in page again')
  })
  it('certificates: the state, the user for the admin only, and the name of the file', () => {
    const certs = [
      { id: '1', name: 'pc', owner: 'admin', created_at: '2026-01-02', expires_at: '2099-01-02', revoked_at: null },
      { id: '2', name: 'phone', owner: 'ann', created_at: '2026-01-01', expires_at: '2099-01-01', revoked_at: '2026-02-01' },
      { id: '3', name: 'old', owner: 'ann', created_at: '2020-01-01', expires_at: '2021-01-01', revoked_at: null },
    ]
    expect(certs.map(c => P.certificateState(c))).toEqual(['valid', 'revoked', 'expired'])
    expect(P.sortRows(certs, P.certificateColumns(true), { key: 'User', desc: false }).map((c: { id: string }) => c.id)).toEqual(['1', '2', '3'])
    expect(P.certificateColumns(false).map((c: { label: string }) => c.label)).not.toContain('User')
    expect([certs[0], { ...certs[1], sandbox: 'p9m-shop' }, { ...certs[1], sandbox: 'p9m-shop', program: true }].map(P.certificateOpens)).toEqual(['Everything', 'p9m-shop', 'p9m-shop (a program)'])
    expect(['Ann’s phone', 'Árvíz tűrő', '../x', '手机'].map(P.certificateFile)).toEqual(['p9m-ann-s-phone.p12', 'p9m-arviz-turo.p12', 'p9m-x.p12', 'p9m-certificate.p12'])
  })
  it('SSH keys: the newest first', () => {
    const keys = [{ name: 'a', created_at: '2026-01-02T00:00:00Z' }, { name: 'b', created_at: '2026-12-02T00:00:00Z' }]
    expect(P.sortRows(keys, P.SSH_KEY_COLUMNS, { key: 'Added', desc: true }).map((k: { name: string }) => k.name)).toEqual(['b', 'a'])
  })
})
