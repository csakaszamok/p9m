import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { judgeData, recordVersion, stepOver } from '../../services/versionStep'

describe('one minor version at a time', () => {
  it.each([
    // [from, to, what to install first; null: goes on]
    ['0.25.0', '0.26.0', null], ['0.25.9', '0.26.3', null], ['0.26.0', '0.26.4', null], ['0.26.4', '0.26.0', null],
    ['0.24.2', '0.26.0', '0.25'], ['0.25.1', '0.28.0', '0.26'], ['0.9.0', '0.11.0', '0.10'],
    // From 0.28 on the odd ones are previews: they may be passed over, or gone through
    ['0.28.0', '0.30.0', null], ['0.28.3', '0.29.0-preview', null], ['0.29.4-preview', '0.30.0', null], ['1.0.0', '1.2.0', null],
    ['0.28.0', '0.31.0-preview', '0.30'], ['0.28.0', '0.32.0', '0.30'], ['0.29.4-preview', '0.31.0-preview', '0.30'], ['1.0.0', '1.3.0-preview', '1.2'],
    ['0.27.0', '0.29.0-preview', '0.28'], ['0.26.0', '0.28.0', '0.27'],
    // An older one is another check's (newerThan)
    ['0.28.0', '0.26.0', null], ['1.0.0', '0.26.0', null],
    // The last minor of a major is not known: any of them to the next major's first
    ['0.30.1', '1.0.0', null], ['0.30.1', '1.0.5', null], ['0.30.1', '1.1.0', '1.0'], ['0.30.1', '2.0.0', '1.0'], ['1.4.0', '2.1.0', '2.0'],
    // A pre-release counts as its version
    ['0.25.0-rc.1', '0.26.0', null], ['0.24.0', '0.26.0-rc.1', '0.25'], ['v0.24.0', '0.26', '0.25'],
  ])('%s to %s: %s', (from, to, first) => { expect(stepOver(from, to)).toBe(first) })

  it.each(['dev', '', '26', 'x0.25.0', '0.25x', null, undefined, 25])('a version it cannot read (%j) is compared with nothing', v => {
    expect([stepOver(v, '0.26.0'), stepOver('0.20.0', v)]).toEqual([null, null])
  })
})

describe('the data here, at a start', () => {
  let data: string
  let warned: string[]
  const record = () => path.join(data, 'executor', 'version.json')
  const judge = (to: string | null = '0.26.0') => judgeData({ data, executor: path.join(data, 'executor'), version: to, warn: s => warned.push(s) })
  const refusal = (to?: string | null) => judge(to).refusal
  const mkdir = (...p: string[]) => fs.mkdirSync(path.join(data, ...p), { recursive: true })
  /** What the web of every version leaves at its first start */
  const ranHere = () => { for (const f of ['registry-auth.crt', 'registry-notify.secret']) fs.writeFileSync(path.join(data, f), 'x') }
  const from25 = () => { ranHere(); for (const d of ['audit', 'copies', 'exports']) mkdir('executor', d) }
  beforeEach(() => { data = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-step-')); mkdir('executor'); warned = []; vi.stubEnv('EXECUTOR_DATA_DIR', path.join(data, 'executor')) })
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(data, { recursive: true, force: true }) })

  it('a new install starts, and is known as one: nothing there, or what setup.sh and the admin put there', () => {
    expect(judge()).toEqual({ refusal: null, fresh: true })
    fs.writeFileSync(path.join(data, 'logo.png'), 'x'); fs.writeFileSync(path.join(data, 'ssh-keys.json'), '[]')
    expect(judge()).toEqual({ refusal: null, fresh: true })
    from25()
    expect(judge()).toEqual({ refusal: null, fresh: false })
    expect(warned).toEqual([])
  })

  describe('a first start', () => {
    /** The one-shot p9m-executor-data of this version: judges, then makes the executor's folder as 0.25 has it */
    const oneShot = async (version: string) => {
      const pkg = path.join(data, 'package.json')
      fs.writeFileSync(pkg, JSON.stringify({ version }))
      vi.stubEnv('P9M_PACKAGE_JSON', pkg); vi.stubEnv('LEGACY_DATA_DIR', data)
      vi.resetModules()
      await import('../../services/executor/requiredVersion')
      ;(await import('../../services/executor/data')).moveExecutorData()
    }
    const executor = async () => { (await import('../../services/versionStep')).recordNewInstall() }
    const files = () => fs.readdirSync(path.join(data, 'executor')).sort()
    const FOLDERS = ['audit', 'copies', 'exports']
    const recorded = () => (JSON.parse(fs.readFileSync(record(), 'utf8')) as { version: string }).version

    it('its version is recorded by the executor, once Docker was found good, and not by the one-shot', async () => {
      await oneShot('0.26.0')
      expect(fs.existsSync(record())).toBe(false)
      await executor()
      expect([recorded(), files()]).toEqual(['0.26.0', [...FOLDERS, 'version.json']])
      ranHere()
      expect(refusal('0.27.0')).toBeNull()
    })
    it("that ends before the executor is not taken for 0.25's: any later version is a new install too", async () => {
      await oneShot('0.26.0')
      expect(judge('0.28.0')).toEqual({ refusal: null, fresh: true })
      await oneShot('0.28.0'); await executor()
      expect(recorded()).toBe('0.28.0')
    })
    it('refused for its Docker, then 0.25 taken instead: that is 0.25, whose next is 0.26', async () => {
      await oneShot('0.26.0')
      ranHere()
      expect(refusal('0.27.0')).toMatch(/newest 0\.26 /)
      expect(judge('0.26.0')).toEqual({ refusal: null, fresh: false })
      // The upgrade is recorded once it is through, not at once as a new install's
      await oneShot('0.26.0'); await executor()
      expect(files()).toEqual(FOLDERS)
    })
    // The folders are 0.26's own there, no proof of 0.25; 0.24 closes the executor's folder again (root, as in the one-shot)
    it.runIf(process.getuid?.() === 0)('refused for its Docker, then 0.24 taken instead: that is 0.24, whose next is 0.25', async () => {
      await oneShot('0.26.0')
      ranHere()
      const dir = path.join(data, 'executor')
      fs.chmodSync(dir, 0o700)
      expect(judge('0.26.0').refusal).toMatch(/before 0\.25\.0.*newest 0\.25 .*rm data\/executor\/new-install/)
      expect(judge('0.26.0').refusal).not.toMatch(/mkdir/)
      // A disk without modes and owners shows the same for everything: it cannot be told, so it goes on
      for (const [mode, gid] of [[0o777, 0], [0o755, 0], [0o700, 0]]) {
        fs.chmodSync(dir, mode); fs.chownSync(dir, 0, gid)
        expect(judge('0.26.0'), mode.toString(8)).toEqual({ refusal: null, fresh: false })
      }
    })
    it('the mark beside a record says nothing, and goes', async () => {
      await oneShot('0.26.0'); fs.writeFileSync(record(), '{"version":"0.27.1"}')
      await executor()
      expect([recorded(), files()]).toEqual(['0.27.1', [...FOLDERS, 'version.json']])
    })
  })

  it('data that has a version keeps it until a start is through', async () => {
    const load = async (version: string) => {
      const pkg = path.join(data, 'package.json')
      fs.writeFileSync(pkg, JSON.stringify({ version }))
      vi.stubEnv('P9M_PACKAGE_JSON', pkg); vi.stubEnv('LEGACY_DATA_DIR', data)
      vi.resetModules()
      await import('../../services/executor/requiredVersion')
    }
    from25(); fs.writeFileSync(record(), '{"version":"0.26.0"}')
    await load('0.27.0')
    expect(JSON.parse(fs.readFileSync(record(), 'utf8'))).toEqual({ version: '0.26.0' })
  })

  it("0.25's without the registry's files: by the executor's folder alone", () => {
    for (const d of ['audit', 'copies', 'exports']) mkdir('executor', d)
    expect(judge()).toEqual({ refusal: null, fresh: false })
    expect(refusal('0.27.0')).toMatch(/newest 0\.26 /)
  })

  // Root and a file system with owners: as in the one-shot
  it.runIf(process.getuid?.() === 0)("0.25's that lost an empty folder: known by the folder's mode and group, which 0.24 does not leave", () => {
    from25(); fs.rmdirSync(path.join(data, 'executor', 'exports'))
    const dir = path.join(data, 'executor')
    fs.chmodSync(dir, 0o750)
    expect(refusal()).toMatch(/before 0\.25\.0/)
    fs.chownSync(dir, 0, 10001)
    expect(refusal()).toBeNull()
    fs.chmodSync(dir, 0o700)
    expect(refusal()).toMatch(/before 0\.25\.0/)
  })

  it("0.25's data, which has no record: 0.26 goes on, 0.27 names 0.26", () => {
    from25()
    expect(refusal()).toBeNull()
    expect(refusal('0.27.0')).toMatch(/^data\/ is from Purgatorium 0\.25,.*0\.27\.0.*newest 0\.26 /)
    expect(warned).toEqual([])
  })

  it.each([['0.23, no data/executor', () => fs.rmdirSync(path.join(data, 'executor'))], ['0.23, the folder made by Docker', () => {}], ['0.24', () => { mkdir('executor', 'audit'); mkdir('executor', 'copies') }]])(
    'data from before 0.25 (%s) is refused, naming the way and what to do if it is 0.25 after all, whatever version runs', (is, make) => {
      ranHere(); make()
      for (const to of ['0.26.0', '0.27.1', 'dev', null]) {
        const said = refusal(to)!
        expect(said).toMatch(/^data\/ is from a Purgatorium before 0\.25\.0,.*newest 0\.25 /)
        expect(said).toMatch(/If 0\.25 did run here.*copies.*exports.*mkdir -p data\/executor\/copies data\/executor\/exports/)
        // From 0.24 it is one step; from older ones 0.24 comes before
        if (is === '0.24') expect(said).not.toMatch(/each minor version/)
        else expect(said).toMatch(/through each minor version, up to the newest 0\.25 /)
      }
    })

  it('the record decides, whatever else is there', () => {
    ranHere()
    recordVersion('0.26.1')
    expect(JSON.parse(fs.readFileSync(record(), 'utf8'))).toEqual({ version: '0.26.1' })
    expect([refusal('0.26.1'), refusal('0.27.0')]).toEqual([null, null])
    expect(refusal('0.28.0')).toMatch(/^data\/ is from Purgatorium 0\.26\.1,.*newest 0\.27 /)
    recordVersion('0.27.0')
    expect(refusal('0.28.0')).toBeNull()
  })

  it("a newer version's data is refused, a patch newer too: there is no way back", () => {
    from25()
    for (const [was, now] of [['0.27.0', '0.26.4'], ['1.0.0', '0.30.2'], ['0.26.4', '0.26.3'], ['0.26.10', '0.26.9'], ['0.26.1-rc.1', '0.26.0']]) {
      recordVersion(was)
      const said = refusal(now)!
      expect(said, was).toContain(`data/ is from Purgatorium ${was}, newer than this one (${now})`)
      expect(said).toMatch(/no way back to an older version \(docs\/upgrading\.md.*Nothing in data\/ was changed.*can simply be started again/)
      expect(said).not.toContain('\n')
    }
    // The same version, and one that differs only in what comes after its numbers
    for (const [was, now] of [['0.26.1', '0.26.1'], ['0.26.1-rc.1', '0.26.1'], ['0.26.1', '0.26.1-rc.1']]) { recordVersion(was); expect(refusal(now), was).toBeNull() }
    expect(JSON.parse(fs.readFileSync(record(), 'utf8'))).toEqual({ version: '0.26.1' })
  })

  it('it says in one line where to get that version, where to read on, and that the old one can be started again', () => {
    from25(); recordVersion('0.26.1')
    const said = refusal('0.29.0')!
    expect(said).not.toContain('\n')
    for (const part of ['https://github.com/csakaszamok/p9m/releases?q=0.27', 'docs/upgrading.md', 'one minor version at a time', 'Nothing in data/ was changed', 'can simply be started again']) expect(said).toContain(part)
  })

  it.each(['', '{"vers', 'null', '[]', '{"version":"dev"}', '{"version":26}'])('a damaged record (%j) stops nobody, and is said', text => {
    from25(); fs.writeFileSync(record(), text)
    expect(refusal('0.29.0')).toBeNull()
    expect(warned).toHaveLength(1)
    expect(warned[0]).toMatch(/WARNING.*version\.json.*older than this one, or newer, stop here.*one minor version at a time/)
  })

  it('a version that is none (dev) runs on any data with a record, says so, and records nothing', () => {
    from25(); recordVersion('0.26.1')
    expect(refusal('dev')).toBeNull()
    expect(warned.join()).toMatch(/WARNING/)
    recordVersion('dev'); recordVersion(null)
    expect(JSON.parse(fs.readFileSync(record(), 'utf8'))).toEqual({ version: '0.26.1' })
  })
})
