import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { writeFileAtomic, type ListFile } from '../../../services/atomicWrite'
import { inside, openFolder } from '../../../services/webUser'
import { LISTS, moveLoginData, takeLists, tryAs } from '../../../services/login/data'
import { addSshKey, sshKeysOf } from '../../../services/sshKeys'
import { addCreatedSandbox, createToken, listTokens, resolveToken } from '../../../services/tokens'
import { createCreatorToken } from '../../helpers/creatorToken'
import { testSocket } from '../../helpers/testSocket'

const TOKENS = 'access-tokens.json', KEYS = 'ssh-keys.json'
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f ann@laptop'
const root = process.getuid?.() === 0
const NOW = new Date('2026-12-22T10:00:00Z')

let top: string, from: string, to: string
const said: string[] = []
// Only root can give files away: run by another user (a CI runner), each start says so, and that is not what is tested
const notGiven = (s: string) => process.getuid?.() !== 0 && / could not be given to 10002:/.test(s)
const log = (s: string) => { if (!notGiven(s)) said.push(s) }
beforeEach(() => {
  said.length = 0
  top = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-login-data-'))
  from = path.join(top, 'data'); to = path.join(from, 'login')
  fs.mkdirSync(from)
})
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(top, { recursive: true, force: true }) })

/** A list as 0.25's web wrote it */
const old = (name: string, dir = from): ListFile => ({ file: path.join(dir, name), write: writeFileAtomic })
const at = (name: string) => old(name, to)
const text = (dir: string, name: string) => fs.readFileSync(path.join(dir, name), 'utf8')
const move = () => moveLoginData({ from, to, log })
const take = () => takeLists({ from, to, log })
const here = (dir: string) => fs.readdirSync(dir).filter(f => f !== 'login').sort()
/** Names, contents, modes: that nothing changed */
const state = (dir: string) => (fs.readdirSync(dir, { recursive: true }) as string[]).sort().map(f => {
  const s = fs.lstatSync(path.join(dir, f))
  return [f, s.mode, s.ino, s.isFile() && s.size < 1e6 ? text(dir, f) : '']
})
const seed = () => {
  const { token } = createToken('ann@x.test', 'laptop', 'never', NOW, null, old(TOKENS))
  addSshKey('ann@x.test', KEY, undefined, NOW, old(KEYS))
  return token
}
const planted = () => {
  const file = path.join(top, 'planted')
  const { token } = createToken('ann@x.test', 'planted', 'never', NOW, null, { file, write: writeFileAtomic })
  fs.renameSync(file, path.join(from, TOKENS))
  return token
}
const resolves = (token: string) => resolveToken(token, NOW, at(TOKENS))?.owner ?? null

describe.skipIf(process.platform !== 'linux')('the lists move, once', () => {
  it('moves both lists, leaves .moved, and the tokens resolve', () => {
    const token = seed()
    const was = LISTS.map(f => text(from, f))
    expect(move()).toEqual({ moved: [...LISTS], newer: [] })
    expect(LISTS.map(f => text(to, f))).toEqual(was)
    expect(LISTS.map(f => text(from, `${f}.moved`))).toEqual(was)
    expect(here(from)).toEqual([`${TOKENS}.moved`, `${KEYS}.moved`])
    expect(here(to)).toEqual([...LISTS]) // no temporary file left
    expect(resolves(token)).toBe('ann@x.test')
    expect(sshKeysOf('ann@x.test', at(KEYS))).toHaveLength(1)
    expect(move()).toEqual({ moved: [], newer: [] })
  })

  it('tokens of every kind and age: limited, creator, from before hints and limits', () => {
    const limited = createToken('ann@x.test', 'ci', '30d', NOW, 'p9m-ann-a', old(TOKENS)).token
    const creator = createCreatorToken('bob@x.test', NOW, ['p9m-bob-a'], old(TOKENS))
    addCreatedSandbox(creator.info.id, 'p9m-bob-b', old(TOKENS))
    const first = createToken('admin', 'first', 'never', NOW, null, old(TOKENS)).token
    const list = JSON.parse(text(from, TOKENS)) as Array<Record<string, unknown>>
    for (const f of ['sandbox', 'hint', 'last_used_at']) delete list[2][f]
    writeFileAtomic(path.join(from, TOKENS), JSON.stringify(list, null, 2))
    expect(move().moved).toEqual([TOKENS])
    expect(resolveToken(limited, NOW, at(TOKENS))).toMatchObject({ owner: 'ann@x.test', sandbox: 'p9m-ann-a', creator: null })
    expect(resolveToken(creator.token, NOW, at(TOKENS))).toMatchObject({ owner: 'bob@x.test', creator: ['p9m-bob-a', 'p9m-bob-b'] })
    expect(resolveToken(first, NOW, at(TOKENS))).toMatchObject({ owner: 'admin', sandbox: null, creator: null })
  })

  it('a record without what it needs, which 0.25 reads without complaint: moved as it is, and said', () => {
    const token = seed()
    const list = JSON.parse(text(from, TOKENS)) as unknown[]
    writeFileAtomic(path.join(from, TOKENS), JSON.stringify([{ owner: 'old@x.test', name: 'half' }, ...list]))
    expect(listTokens(undefined, old(TOKENS))).toHaveLength(2)
    expect(resolveToken(token, NOW, old(TOKENS))).not.toBe(null)
    expect(move().moved).toEqual([...LISTS])
    expect(resolves(token)).toBe('ann@x.test')
    expect(said.join('\n')).toMatch(/access-tokens\.json: 1 .*id, owner or hash/)
  })

  it('nothing in data/: writes empty lists; a list planted later is not taken', () => {
    expect(move()).toEqual({ moved: [], newer: [] })
    const token = planted()
    expect(move()).toEqual({ moved: [], newer: [TOKENS] })
    expect(LISTS.map(f => JSON.parse(text(to, f)))).toEqual([[], []])
    expect(resolves(token)).toBe(null)
  })

  it('only one list in data/: the other is empty from then on', () => {
    addSshKey('ann@x.test', KEY, undefined, NOW, old(KEYS))
    expect(move()).toEqual({ moved: [KEYS], newer: [] })
    expect(text(to, TOKENS)).toBe('[]')
  })

  it('a newer file in data/ is not taken, and the log names the command', () => {
    const token = seed(); move(); said.length = 0
    const later = planted()
    const before = [state(from), state(to)]
    expect(move()).toEqual({ moved: [], newer: [TOKENS] })
    expect([state(from), state(to)]).toEqual(before)
    expect([resolves(token), resolves(later)]).toEqual(['ann@x.test', null])
    expect(said).toHaveLength(1)
    expect(said[0]).toContain('docker compose run --rm p9m-login-data take-lists')
  })

  it('a file beside a moved list is never opened: a link, a FIFO or no JSON there stops nothing', () => {
    seed(); move()
    fs.symlinkSync('/etc/passwd', path.join(from, TOKENS))
    execFileSync('mkfifo', [path.join(from, KEYS)])
    const open = vi.spyOn(fs, 'openSync')
    expect(move()).toEqual({ moved: [], newer: [...LISTS] })
    expect(open.mock.calls.map(c => String(c[0])).filter(f => f.startsWith(from) && !f.startsWith(to) && f !== from)).toEqual([])
  })

  const bad: Array<[string, (f: string) => void]> = [
    ['a link', f => { fs.renameSync(f, `${top}/real`); fs.symlinkSync(`${top}/real`, f) }],
    ['a FIFO', f => { fs.rmSync(f); execFileSync('mkfifo', [f]) }],
    ['a folder', f => { fs.rmSync(f); fs.mkdirSync(f) }],
    ['far too large', f => fs.truncateSync(f, 65 * 1024 * 1024)],
    ['broken JSON', f => fs.writeFileSync(f, '[{"id":"SECRET"')],
    ['empty', f => fs.writeFileSync(f, '')],
    ['no array', f => fs.writeFileSync(f, '{}')],
    ['null in it', f => fs.writeFileSync(f, '[null]')],
  ]
  it.each(LISTS.flatMap(f => bad.map(([what, make]) => [f, what, make] as const)))('%s, %s: the start stops, names it, and nothing is written', (f, _, make) => {
    seed(); make(path.join(from, f))
    const before = state(from).filter(s => s[0] !== 'login')
    let why = ''
    try { move() } catch (err) { why = (err as Error).message }
    expect(why).toContain(path.join(from, f))
    expect(why).not.toContain('SECRET')
    expect(here(to)).toEqual([])
    expect(state(from).filter(s => s[0] !== 'login')).toEqual(before)
  })

  it('a file that grows past the limit while it is read is not taken', () => {
    seed()
    const real = fs.fstatSync
    vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number) => {
      const s = real(fd)
      if (s.isFile() && s.ino === fs.lstatSync(path.join(from, TOKENS)).ino) fs.truncateSync(path.join(from, TOKENS), 65 * 1024 * 1024)
      return s
    }) as typeof fs.fstatSync)
    expect(move).toThrow(/access-tokens\.json/)
    expect(here(to)).toEqual([])
  })

  it('no data/ there (a mount that is missing): stops, or the lists would be empty for good', () => {
    expect(() => moveLoginData({ from: `${top}/none`, to: `${top}/login`, log })).toThrow(/none/)
    expect(fs.existsSync(`${top}/login`)).toBe(false)
  })

  it('cut after the write: the next start is fine', () => {
    const token = seed()
    const real = fs.renameSync
    const cut = vi.spyOn(fs, 'renameSync').mockImplementation((a, b) => { if (String(b).endsWith('.moved')) throw Object.assign(new Error('cut'), { code: 'EIO' }); real(a, b) })
    move(); cut.mockRestore()
    expect(here(from)).toEqual([...LISTS])
    const taken = LISTS.map(f => text(to, f))
    expect(move()).toEqual({ moved: [], newer: [...LISTS] })
    expect(LISTS.map(f => text(to, f))).toEqual(taken)
    expect(resolves(token)).toBe('ann@x.test')
  })

  it('cut between the two lists: the next start takes the second', () => {
    seed(); move()
    fs.rmSync(path.join(to, KEYS)); fs.renameSync(path.join(from, `${KEYS}.moved`), path.join(from, KEYS))
    expect(move()).toEqual({ moved: [KEYS], newer: [] })
    expect(sshKeysOf('ann@x.test', at(KEYS))).toHaveLength(1)
  })

  it('a full disk: stops, neither list is there, the originals stay; with room again the next start takes both', () => {
    const token = seed()
    const real = fs.writeFileSync
    let n = 0
    const full = vi.spyOn(fs, 'writeFileSync').mockImplementation(((f: number, d: Buffer) => { if (++n === 2) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); real(f, d) }) as typeof fs.writeFileSync)
    expect(move).toThrow(/ENOSPC/)
    full.mockRestore()
    expect(here(to)).toEqual([])
    expect(here(from)).toEqual([...LISTS])
    expect(move().moved).toEqual([...LISTS])
    expect(resolves(token)).toBe('ann@x.test')
  })

  it('two starts at once: the list that came first stays, and its original is not taken away', () => {
    seed()
    const real = fs.linkSync
    vi.spyOn(fs, 'linkSync').mockImplementation((a, b) => { if (String(b).endsWith(TOKENS)) fs.writeFileSync(path.join(to, TOKENS), '["first"]'); real(a, b) })
    expect(move().moved).toEqual([KEYS])
    expect(text(to, TOKENS)).toBe('["first"]')
    expect(here(from)).toEqual([TOKENS, `${KEYS}.moved`])
    expect(here(to)).toEqual([...LISTS])
  })

  it('a file system without hard links: moved all the same', () => {
    const token = seed()
    vi.spyOn(fs, 'linkSync').mockImplementation(() => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) })
    expect(move().moved).toEqual([...LISTS])
    expect(here(to)).toEqual([...LISTS])
    expect(resolves(token)).toBe('ann@x.test')
  })

  it('a list an older web still writes meanwhile: the change is not lost without a word', () => {
    seed()
    const real = fs.linkSync
    vi.spyOn(fs, 'linkSync').mockImplementation((a, b) => { real(a, b); if (String(b).endsWith(TOKENS)) createToken('bob@x.test', 'late', 'never', NOW, null, old(TOKENS)) })
    expect(move()).toEqual({ moved: [...LISTS], newer: [TOKENS] })
    expect(listTokens('bob@x.test', old(TOKENS))).toHaveLength(1)
    expect(said.join('\n')).toContain('take-lists')
    expect(said.join('\n')).toContain('a token revoked there still works')
  })

  it.each([
    ['a file', () => fs.writeFileSync(path.join(from, `${TOKENS}.moved`), 'older'), true],
    ['a link', () => { fs.writeFileSync(`${top}/victim`, 'mine'); fs.symlinkSync(`${top}/victim`, path.join(from, `${TOKENS}.moved`)) }, true],
    ['a folder', () => fs.mkdirSync(path.join(from, `${TOKENS}.moved`)), false],
  ])('.moved is there already, %s: the start goes on, nothing outside is written', (_, make, replaced) => {
    const token = seed(); const was = text(from, TOKENS); make()
    expect(move().moved).toEqual([...LISTS])
    expect(resolves(token)).toBe('ann@x.test')
    if (fs.existsSync(`${top}/victim`)) expect(fs.readFileSync(`${top}/victim`, 'utf8')).toBe('mine')
    expect(text(from, replaced ? `${TOKENS}.moved` : TOKENS)).toBe(was)
    if (!replaced) expect(said.join('\n')).toMatch(/access-tokens\.json.*EISDIR/)
  })

  it('a login folder that is a link, or a file, is refused; nothing goes through it', () => {
    seed()
    fs.mkdirSync(`${top}/elsewhere`)
    fs.symlinkSync(`${top}/elsewhere`, to)
    expect(move).toThrow(/login.*link/)
    expect(take).toThrow(/login.*link/)
    expect(here(`${top}/elsewhere`)).toEqual([])
    fs.rmSync(to); fs.symlinkSync(`${top}/not-there`, to)
    expect(move).toThrow(/login.*link/)
    fs.rmSync(to); fs.writeFileSync(to, '')
    expect(move).toThrow(/login/)
    expect(here(from)).toEqual([...LISTS])
  })

  it.each([TOKENS, 'sessions.json'])('%s in the login folder that is a link: refused, its target untouched', f => {
    seed(); fs.mkdirSync(to)
    fs.writeFileSync(`${top}/victim`, 'mine', { mode: 0o644 }); fs.symlinkSync(`${top}/victim`, path.join(to, f))
    expect(move).toThrow(new RegExp(`${f}.*link`))
    expect([fs.readFileSync(`${top}/victim`, 'utf8'), fs.statSync(`${top}/victim`).mode & 0o777]).toEqual(['mine', 0o644])
    expect(here(from)).toEqual([...LISTS])
  })

  it.each([TOKENS, 'sessions.json'])('%s in the login folder is a hard link to a file of the web\'s: a file of its own from then on', f => {
    fs.mkdirSync(to)
    fs.writeFileSync(path.join(from, 'x'), '[]'); fs.linkSync(path.join(from, 'x'), path.join(to, f))
    const web = fs.statSync(path.join(from, 'x'))
    move()
    fs.writeFileSync(path.join(from, 'x'), 'planted')
    expect(text(to, f)).toBe('[]')
    expect(fs.statSync(path.join(to, f)).nlink).toBe(1)
    expect(fs.statSync(path.join(to, f)).mode & 0o777).toBe(0o600)
    expect([fs.statSync(path.join(from, 'x')).uid, fs.statSync(path.join(from, 'x')).mode]).toEqual([web.uid, web.mode])
    if (root) expect(fs.statSync(path.join(to, f)).uid).toBe(10002)
    expect(here(to)).toEqual([...new Set([...LISTS, f])].sort())
  })

  it.each(['another file', 'nothing'])('a hard link that p9m-login replaced while it was read (%s is there now): that stays, no temporary file', what => {
    fs.mkdirSync(to)
    const sessions = path.join(to, 'sessions.json')
    fs.writeFileSync(path.join(from, 'x'), '"old"'); fs.linkSync(path.join(from, 'x'), sessions)
    const real = fs.fsyncSync
    let first = true
    // The copy is on the disk, the rename comes next
    const spy = vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      real(fd)
      if (!first) return
      first = false
      fs.rmSync(sessions)
      if (what !== 'nothing') fs.writeFileSync(sessions, '"new"', { mode: 0o600 })
    })
    move(); spy.mockRestore()
    if (what === 'nothing') expect(fs.existsSync(sessions)).toBe(false)
    else expect(text(to, 'sessions.json')).toBe('"new"')
    expect(here(to).filter(f => f.endsWith('.tmp'))).toEqual([])
  })

  it('the lists and both folders are on the disk before an original is renamed', () => {
    seed()
    const did: string[] = []
    const { fsyncSync, renameSync } = fs
    vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => { did.push(`sync ${path.relative(top, fs.readlinkSync(`/proc/self/fd/${fd}`)).replace(/\.[0-9a-f]{12}\.tmp$/, '')}`); fsyncSync(fd) })
    vi.spyOn(fs, 'renameSync').mockImplementation((a, b) => { did.push(`rename ${path.basename(String(b))}`); renameSync(a, b) })
    move()
    const moved = did.findIndex(d => d.endsWith('.moved'))
    expect(did.slice(0, moved)).toEqual([`sync data/login/.${TOKENS}`, `sync data/login/.${KEYS}`, 'sync data/login', 'sync data'])
    expect(did.slice(moved)).toEqual([`rename ${TOKENS}.moved`, `rename ${KEYS}.moved`, 'sync data'])
  })

  it('temporary files left by a kill go; a fresh one, of a start that runs now, and other names stay', () => {
    seed(); move()
    const left = `.${TOKENS}.0123456789ab.tmp`, fresh = `.${KEYS}.0123456789ab.tmp`, other = `${TOKENS}.17.tmp`
    fs.linkSync(path.join(to, TOKENS), path.join(to, left)) // killed between the link and the removal
    for (const f of [fresh, other]) fs.writeFileSync(path.join(to, f), '')
    for (const f of [left, other]) fs.utimesSync(path.join(to, f), new Date(0), new Date(0))
    const { ino } = fs.statSync(path.join(to, TOKENS))
    move()
    expect(here(to)).toEqual([fresh, ...LISTS, other].sort())
    expect(fs.statSync(path.join(to, TOKENS)).ino).toBe(ino)
  })

  it('a FIFO in the login folder, or folders too deep: refused, nothing hangs', () => {
    seed(); fs.mkdirSync(to)
    execFileSync('mkfifo', [path.join(to, 'pipe')])
    expect(move).toThrow(/pipe.*not a file/)
    fs.rmSync(path.join(to, 'pipe')); fs.mkdirSync(path.join(to, 'd/'.repeat(30)), { recursive: true })
    expect(move).toThrow(/too deep/)
    expect(here(from)).toEqual([...LISTS])
  })

  it('a list lost after the move: empty, never read from .moved, and said with what to do; which brings it back', () => {
    const token = seed(); move(); said.length = 0
    fs.rmSync(to, { recursive: true })
    expect(move()).toEqual({ moved: [], newer: [] })
    expect(LISTS.map(f => text(to, f))).toEqual(['[]', '[]'])
    for (const f of LISTS) expect(said.filter(s => s.includes(`${path.join(from, f)}.moved`) && s.includes('WARNING') && s.includes('take-lists'))).toHaveLength(1)
    for (const f of LISTS) fs.renameSync(path.join(from, `${f}.moved`), path.join(from, f))
    expect(take().taken).toEqual([...LISTS])
    expect(resolves(token)).toBe('ann@x.test')
  })

  it('an empty list written on a new server: one line for each, no warning', () => {
    move()
    expect(said).toHaveLength(2)
    for (const f of LISTS) expect(said.filter(s => s.includes(f) && /empty/.test(s) && !/WARNING/.test(s))).toHaveLength(1)
    move()
    expect(said).toHaveLength(2)
  })

  it('modes at every start: the folder 0700, what is in it 0600', () => {
    seed(); move()
    fs.writeFileSync(path.join(to, 'sessions.json'), '{}'); fs.mkdirSync(path.join(to, 'd'))
    fs.chmodSync(to, 0o755); fs.chmodSync(path.join(to, TOKENS), 0o4666); fs.chmodSync(path.join(to, 'sessions.json'), 0o644)
    move()
    const mode = (f: string) => fs.statSync(path.join(to, f)).mode & 0o7777
    expect(['', TOKENS, KEYS, 'sessions.json', 'd'].map(mode)).toEqual([0o700, 0o600, 0o600, 0o600, 0o700])
  })

  it.skipIf(!root)("owners at every start: p9m-login's, its volumes' roots too; what is in data/ keeps its own", () => {
    seed(); fs.chownSync(path.join(from, TOKENS), 10001, 10001)
    const volume = path.join(top, 'volume'); fs.mkdirSync(volume); fs.writeFileSync(path.join(volume, 'sock'), '')
    const run = () => moveLoginData({ from, to, volumes: [volume, `${top}/none`], log })
    const own = (p: string) => { const s = fs.lstatSync(p); return `${s.uid}:${s.gid}` }
    run()
    const all = ['', ...LISTS].map(f => path.join(to, f))
    expect([...all, volume].map(own)).toEqual(Array(4).fill('10002:10002'))
    expect([own(path.join(from, `${TOKENS}.moved`)), own(from), own(path.join(volume, 'sock'))]).toEqual(['10001:10001', '0:0', '0:0'])
    for (const p of all) fs.chownSync(p, 10001, 10001) // 0.25's p9m-web-data, after a rollback
    run()
    expect(all.map(own)).toEqual(Array(3).fill('10002:10002'))
    expect(execFileSync('stat', ['-c', '%a', volume]).toString().trim()).toBe('755')
  })

  it.skipIf(!root)("p9m-login's user reads and writes the lists, the web's cannot", () => {
    seed(); fs.chmodSync(top, 0o755); move()
    const as = (uid: number, line: string) => { try { return execFileSync('sh', ['-c', line], { uid, gid: uid, stdio: 'pipe' }).toString() } catch { return 'refused' } }
    expect(as(10002, `cat ${to}/${TOKENS} > /dev/null && echo x > ${to}/new && echo ok`)).toBe('ok\n')
    expect(as(10001, `cat ${to}/${TOKENS}`)).toBe('refused')
  })

  it('owners that cannot be changed (Docker Desktop): said once, with names as they are safe to print; the modes are set all the same', () => {
    seed(); fs.mkdirSync(to, { mode: 0o755 }); fs.writeFileSync(path.join(to, 'a\nb'), '', { mode: 0o644 })
    vi.spyOn(fs, 'fchownSync').mockImplementation(() => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) })
    expect(moveLoginData({ from, to, owner: { uid: 4242, gid: 4242 }, log, tried: () => '' }).moved).toEqual([...LISTS])
    const line = said.filter(s => /chown -R 4242:4242/.test(s))
    expect(line).toHaveLength(1)
    expect(line[0]).not.toContain('\n')
    expect(line[0]).toContain('a\\nb')
    expect(['', 'a\nb', ...LISTS].map(f => fs.statSync(path.join(to, f)).mode & 0o7777)).toEqual([0o700, 0o600, 0o600, 0o600])
  })
})

// NFS with root_squash: root in the container is nobody there, so the folder stays 0700 and another's
describe.skipIf(process.platform !== 'linux')("a folder that cannot be given to p9m-login's user", () => {
  const chowns: Array<[string, () => void]> = [
    ['fails', () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) }],
    ['does nothing', () => {}],
  ]
  const all = () => state(top).map(([f, mode, ino, content]) => [f, mode, ino, content])

  it.skipIf(!root).each(chowns)('a chown that %s: refused with what to do, and nothing is changed', (_, chown) => {
    seed()
    for (const there of [false, true]) {
      if (there) { fs.mkdirSync(to, { mode: 0o755 }); fs.writeFileSync(path.join(to, 'sessions.json'), '{}', { mode: 0o644 }) }
      const before = all()
      vi.spyOn(fs, 'fchownSync').mockImplementation(chown)
      expect(move, `there: ${there}`).toThrow(/data\/login.*10002:10002.*no list was changed.*root_squash/)
      expect(take, `there: ${there}`).toThrow(/root_squash/)
      vi.restoreAllMocks()
      expect(all()).toEqual(before)
    }
  })
  it('data/ takes no new folder: refused the same way', () => {
    seed()
    const real = fs.mkdirSync
    vi.spyOn(fs, 'mkdirSync').mockImplementation(((p: string, o: object) => { if (p.startsWith(from)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); return real(p, o) }) as never)
    expect(move).toThrow(/no list was changed.*root_squash/)
    expect(here(from)).toEqual([...LISTS])
  })
  it('its user can use it all the same (Docker Desktop), or it cannot be tried: it goes on', () => {
    vi.spyOn(fs, 'fchownSync').mockImplementation(() => {})
    for (const answer of ['', null]) {
      seed(); fs.rmSync(to, { recursive: true, force: true })
      const tried = vi.fn(() => answer)
      expect(moveLoginData({ from, to, owner: { uid: 4242, gid: 4242 }, log, tried }).moved).toEqual([...LISTS])
      expect(tried).toHaveBeenCalledTimes(1)
      expect(here(from)).toEqual([`${TOKENS}.moved`, `${KEYS}.moved`])
    }
  })
  it.skipIf(!root)('one that can be given is not tried, nor is one that was', () => {
    seed()
    const tried = vi.fn(() => 'no')
    const run = () => moveLoginData({ from, to, log, tried })
    run(); run()
    expect(tried).not.toHaveBeenCalled()
  })
  it.skipIf(!root)('is tried as that user, also below a folder it may not enter', () => {
    fs.mkdirSync(to, { mode: 0o700 })
    const asked = () => { const fd = openFolder(to); try { return tryAs(fd, { uid: 10002, gid: 10002 }) } finally { fs.closeSync(fd) } }
    expect(asked()).toMatch(/denied/i)
    fs.chownSync(to, 10002, 10002)
    expect(asked()).toBe('')
    expect(here(to)).toEqual([])
    // Cut short: what it wrote goes all the same
    fs.writeFileSync(path.join(to, '.try'), '', { mode: 0o600 })
    expect(asked()).toMatch(/denied/i)
    expect(here(to)).toEqual([])
  })
  it('both lists moved long ago: nothing is tried, so a full disk does not stop the start', () => {
    seed(); move()
    vi.spyOn(fs, 'fchownSync').mockImplementation(() => {})
    const tried = vi.fn(() => 'ENOSPC')
    const mkdir = vi.spyOn(fs, 'mkdirSync')
    expect(moveLoginData({ from, to, owner: { uid: 4242, gid: 4242 }, log, tried })).toEqual({ moved: [], newer: [] })
    expect(tried).not.toHaveBeenCalled()
    expect(mkdir).not.toHaveBeenCalled()
    // One is still to come
    fs.renameSync(path.join(to, KEYS), path.join(from, KEYS))
    expect(() => moveLoginData({ from, to, owner: { uid: 4242, gid: 4242 }, log, tried })).toThrow(/ENOSPC/)
  })
  it.each([['ENOSPC', '.try: No space left on device'], ['EDQUOT', '.try: Disk quota exceeded']])('%s: says that there is no room, not that the file system is the wrong one', (code, text) => {
    seed()
    vi.spyOn(fs, 'fchownSync').mockImplementation(() => {})
    // What it wrote stays: the folder that cannot go hides nothing
    const tried = (dir: number) => { fs.writeFileSync(inside(dir, 'left'), ''); return text }
    const start = (how: typeof tried) => { try { moveLoginData({ from, to, owner: { uid: 4242, gid: 4242 }, log, tried: how }); return '' } catch (err) { return (err as Error).message } }
    const real = fs.mkdirSync
    const said = [start(tried)]
    vi.spyOn(fs, 'mkdirSync').mockImplementation(((p: string, o: object) => { if (p.startsWith(from)) throw Object.assign(new Error(code), { code }); return real(p, o) }) as never)
    said.push(start(tried))
    for (const s of said) {
      expect(s).toMatch(new RegExp(`no room.*(${code}|${text}).*no list was changed`))
      expect(s).not.toContain('root_squash')
    }
    expect(LISTS.every(f => fs.existsSync(path.join(from, f)))).toBe(true)
  })
})

describe.skipIf(process.platform !== 'linux')('take-lists', () => {
  /** What was kept of a list, oldest first */
  const before = (name: string) => here(to).filter(f => f.startsWith(`${name}.before-`)).map(f => text(to, f))

  it('takes it, and keeps the old one as .before', () => {
    const token = seed(); move()
    const was = text(to, TOKENS), keys = text(to, KEYS)
    const later = planted()
    expect(take()).toEqual({ taken: [TOKENS] })
    if (root) expect(here(to).map(f => fs.statSync(path.join(to, f)).uid)).toEqual([10002, 10002, 10002])
    expect([resolves(token), resolves(later)]).toEqual([null, 'ann@x.test'])
    expect(before(TOKENS)).toEqual([was])
    expect(text(to, KEYS)).toBe(keys) // none in data/: stays
    expect(here(to)).toHaveLength(3)
    expect(said.at(-1)).toContain(`${TOKENS}.before-`)
    expect(move()).toEqual({ moved: [], newer: [] }) // no warning any more
  })

  it('both or neither: with one that is not of its form nothing changes', () => {
    seed(); move()
    planted(); fs.writeFileSync(path.join(from, KEYS), '{')
    const before = [state(from), state(to)]
    expect(take).toThrow(/ssh-keys\.json/)
    expect([state(from), state(to)]).toEqual(before)
  })

  it('a full disk: nothing changes', () => {
    seed(); move(); planted()
    const before = [state(from), state(to)]
    const real = fs.writeFileSync
    let n = 0
    const full = vi.spyOn(fs, 'writeFileSync').mockImplementation(((f: number, d: Buffer) => { if (++n === 2) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); real(f, d) }) as typeof fs.writeFileSync)
    expect(take).toThrow(/ENOSPC/)
    full.mockRestore()
    expect([state(from), state(to)]).toEqual(before)
  })

  it('a second time: the first .before stays', () => {
    seed(); move()
    const was = text(to, TOKENS)
    planted(); take()
    const second = text(to, TOKENS)
    planted(); take()
    expect(before(TOKENS)).toEqual([was, second])
  })

  it('a list with nothing before it: no word of .before', () => {
    planted(); take()
    expect(said.join('\n')).not.toContain('.before')
  })

  it('both lists, cut between the two last renames: run again, both are taken and both old ones are there', () => {
    seed(); move()
    const was = LISTS.map(f => text(to, f))
    planted(); addSshKey('bob@x.test', KEY, 'late', NOW, old(KEYS))
    const wanted = LISTS.map(f => text(from, f))
    const real = fs.renameSync
    const cut = vi.spyOn(fs, 'renameSync').mockImplementation((a, b) => { if (String(b).endsWith(`/${KEYS}`)) throw Object.assign(new Error('cut'), { code: 'EIO' }); real(a, b) })
    expect(take).toThrow('cut'); cut.mockRestore()
    expect(LISTS.map(f => text(to, f))).toEqual([wanted[0], was[1]])
    expect(here(from)).toEqual(expect.arrayContaining([...LISTS]))
    expect(take()).toEqual({ taken: [...LISTS] })
    expect(LISTS.map(f => text(to, f))).toEqual(wanted)
    LISTS.forEach((f, i) => expect(new Set(before(f))).toEqual(new Set([was[i]])))
  })

  it('cut half-way and run again: .before is still the list from before', () => {
    seed(); move()
    const was = text(to, TOKENS)
    planted()
    const real = fs.renameSync
    const cut = vi.spyOn(fs, 'renameSync').mockImplementation((a, b) => { if (String(b).endsWith('.moved')) throw Object.assign(new Error('cut'), { code: 'EIO' }); real(a, b) })
    take(); cut.mockRestore()
    expect(take()).toEqual({ taken: [TOKENS] })
    expect(before(TOKENS)).toEqual([was])
  })

  it('takes over from a list that is broken there', () => {
    seed(); move()
    fs.writeFileSync(path.join(to, TOKENS), '{broken')
    const later = planted()
    take()
    expect(resolves(later)).toBe('ann@x.test')
  })

  it('nothing in data/: nothing taken, and said', () => {
    seed(); move(); said.length = 0
    const before = state(to)
    expect(take()).toEqual({ taken: [] })
    expect(state(to)).toEqual(before)
    expect(said).toHaveLength(1)
  })
})

describe.skipIf(process.platform !== 'linux')('the one-shot p9m-login-data', { timeout: 60_000 }, () => {
  /** The entry itself, in this process: its exit code and what it said */
  const run = async (env: Record<string, string> = {}, ...args: string[]) => {
    const all = { P9M_COMPOSE: '0.26', LOGIN_DATA_DIR: to, P9M_LOGIN_SOCKET: `${top}/none.sock`, P9M_LOGIN_SCRIPTS_SOCKET: `${top}/none2.sock`, P9M_LOGIN_KEY_OUT: `${top}/key/public.pem`, ...env }
    for (const [k, v] of Object.entries(all)) vi.stubEnv(k, v)
    const out: string[] = []
    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error')].map(s => s.mockImplementation((...a: unknown[]) => { if (!notGiven(a.join(' '))) out.push(a.join(' ')) }))
    const argv = process.argv
    process.argv = ['node', 'moveData.ts', ...args]
    vi.resetModules()
    try {
      const code = await new Promise<number>((resolve, reject) => {
        spies.push(vi.spyOn(process, 'exit').mockImplementation(((c: number) => { resolve(c) }) as never) as never)
        import('../../../services/login/moveData').catch(reject)
      })
      return { code, out: out.join('\n') }
    } finally { process.argv = argv; for (const s of spies) s.mockRestore(); vi.unstubAllEnvs() }
  }

  it('moves, and exits 1 with one plain line when it cannot', async () => {
    const token = seed()
    expect((await run()).code).toBe(0)
    expect(resolves(token)).toBe('ann@x.test')
    fs.rmSync(path.join(to, TOKENS)); fs.writeFileSync(path.join(from, TOKENS), '{')
    const r = await run()
    expect(r.code).toBe(1)
    expect(r.out.trim().split('\n')).toHaveLength(1)
    expect(r.out).toContain(TOKENS)
  })

  it.skipIf(!root)("gives the roots of its three volumes to p9m-login, open to look into", async () => {
    const dirs = ['web', 'scripts', 'key'].map(d => path.join(top, d))
    for (const d of dirs) fs.mkdirSync(d, { mode: 0o700 })
    const r = await run({ P9M_LOGIN_SOCKET: `${dirs[0]}/login.sock`, P9M_LOGIN_SCRIPTS_SOCKET: `${dirs[1]}/scripts.sock`, P9M_LOGIN_KEY_OUT: `${dirs[2]}/public.pem` })
    expect(r.code).toBe(0)
    expect(dirs.map(d => { const s = fs.statSync(d); return [s.uid, s.gid, s.mode & 0o7777] })).toEqual(Array(3).fill([10002, 10002, 0o755]))
  })

  it.each(['P9M_LOGIN_SOCKET', 'P9M_LOGIN_SCRIPTS_SOCKET'])('take-lists stops while p9m-login answers on %s, and takes them when it does not', async name => {
    seed(); await run(); const later = planted()
    const sock = testSocket()
    const server = net.createServer(s => s.destroy())
    await new Promise<void>(r => server.listen(sock, r))
    const before = [state(from), state(to)]
    try {
      const r = await run({ [name]: sock }, 'take-lists')
      expect(r.code).toBe(1)
      expect(r.out).toContain('docker compose stop p9m-login')
      expect([state(from), state(to)]).toEqual(before)
    } finally { await new Promise(r => server.close(r)) }
    expect((await run({ [name]: sock }, 'take-lists')).code).toBe(0)
    expect(resolves(later)).toBe('ann@x.test')
  })

  it('another word is refused: nothing moves', async () => {
    seed()
    expect((await run({}, 'take-list')).code).toBe(1)
    expect(here(from)).toEqual([...LISTS])
  })
})

it("p9m-web-data leaves the login service's folder alone", async () => {
  const give = vi.fn()
  vi.stubEnv('P9M_COMPOSE', '0.26')
  vi.doMock('../../../services/webData', () => ({ giveWebItsFiles: give, copyCerts: () => {} }))
  vi.spyOn(process, 'exit').mockImplementation((() => {}) as never)
  try {
    await import('../../../services/webDataRun')
    expect(give.mock.calls[0][0].skip).toEqual(expect.arrayContaining(['/app/data/login', '/app/data/executor']))
  } finally { vi.doUnmock('../../../services/webData'); vi.unstubAllEnvs() }
})
