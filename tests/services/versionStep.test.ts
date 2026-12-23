import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { oldDataRefusal, recordVersion, stepOver } from '../../services/versionStep'

describe('one minor version at a time', () => {
  it.each([
    // [from, to, what to install first; null: goes on]
    ['0.25.0', '0.26.0', null], ['0.25.9', '0.26.3', null], ['0.26.0', '0.26.4', null], ['0.26.4', '0.26.0', null],
    ['0.24.2', '0.26.0', '0.25'], ['0.25.1', '0.28.0', '0.26'], ['0.9.0', '0.11.0', '0.10'],
    // Going back is not this check's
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
  const refusal = (to: string | null = '0.26.0') => oldDataRefusal({ data, executor: path.join(data, 'executor'), version: to, warn: s => warned.push(s) })
  const mkdir = (...p: string[]) => fs.mkdirSync(path.join(data, ...p), { recursive: true })
  /** What the web of every version leaves at its first start */
  const ranHere = () => { for (const f of ['registry-auth.crt', 'registry-notify.secret']) fs.writeFileSync(path.join(data, f), 'x') }
  const from25 = () => { ranHere(); for (const d of ['audit', 'copies', 'exports']) mkdir('executor', d) }
  beforeEach(() => { data = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-step-')); mkdir('executor'); warned = []; vi.stubEnv('EXECUTOR_DATA_DIR', path.join(data, 'executor')) })
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(data, { recursive: true, force: true }) })

  it('a new install starts: nothing there, what setup.sh and the admin put there, or a first start cut short', () => {
    expect(refusal()).toBeNull()
    fs.writeFileSync(path.join(data, 'logo.png'), 'x'); fs.writeFileSync(path.join(data, 'ssh-keys.json'), '[]')
    expect(refusal()).toBeNull()
    for (const d of ['audit', 'copies', 'exports']) mkdir('executor', d)
    expect([refusal(), refusal('0.27.0')]).toEqual([null, null])
    expect(warned).toEqual([])
  })

  it("0.25's data, which has no record: 0.26 goes on, 0.27 names 0.26", () => {
    from25()
    expect(refusal()).toBeNull()
    expect(refusal('0.27.0')).toMatch(/^data\/ is from Purgatorium 0\.25,.*0\.27\.0.*newest 0\.26 /)
    expect(warned).toEqual([])
  })

  it.each([['0.23, no data/executor', () => fs.rmdirSync(path.join(data, 'executor'))], ['0.23, the folder made by Docker', () => {}], ['0.24', () => { mkdir('executor', 'audit'); mkdir('executor', 'copies') }]])(
    'data from before 0.25 (%s) is refused, naming 0.25, whatever version runs', (_, make) => {
      ranHere(); make()
      for (const to of ['0.26.0', '0.27.1', 'dev', null]) expect(refusal(to)).toMatch(/^data\/ is from a Purgatorium before 0\.25\.0,.*newest 0\.25 /)
    })

  it('the record decides, whatever else is there', () => {
    ranHere()
    recordVersion('0.26.1')
    expect(JSON.parse(fs.readFileSync(record(), 'utf8'))).toEqual({ version: '0.26.1' })
    expect([refusal('0.26.0'), refusal('0.27.0')]).toEqual([null, null])
    expect(refusal('0.28.0')).toMatch(/^data\/ is from Purgatorium 0\.26\.1,.*newest 0\.27 /)
    recordVersion('0.27.0')
    expect(refusal('0.28.0')).toBeNull()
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
    expect(warned[0]).toMatch(/WARNING.*version\.json.*one minor version at a time/)
  })

  it('a version that is none (dev) runs on any data with a record, says so, and records nothing', () => {
    from25(); recordVersion('0.26.1')
    expect(refusal('dev')).toBeNull()
    expect(warned.join()).toMatch(/WARNING/)
    recordVersion('dev'); recordVersion(null)
    expect(JSON.parse(fs.readFileSync(record(), 'utf8'))).toEqual({ version: '0.26.1' })
  })
})
