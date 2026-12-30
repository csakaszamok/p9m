import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { quotaServer } from '../../../services/diskQuota/main'
import { createDiskQuota, FIRST_NUMBER, type Listed } from '../../../services/diskQuota/quota'

/** p9m-quota without a disk that has quotas: what it asks of tool.c, for which folders. The real thing is tests/disk-quota-service.sh */
const GB = 1024 ** 3, ID = 'a'.repeat(64), MARK = `.p9m-quota-${'0'.repeat(32)}`
const SNAPSHOTS = 'io.containerd.snapshotter.v1.overlayfs/snapshots'
let dir: string, asked: string[][], on: boolean, taken: number[], fails: string | null, numbers: Map<string, string>, uses: string, usesAfter: string | null, lines: string[], left: number

const at = (p: string) => path.join(dir, p)
const make = (...folders: string[]) => folders.forEach(f => fs.mkdirSync(at(f), { recursive: true }))
const quota = (defaultLimit = 20 * GB, startMs = 60_000) => createDiskQuota({
  places: { docker: `${dir}/docker`, containerd: `${dir}/containerd`, sandboxes: `${dir}/sandboxes` }, file: at('numbers.json'), defaultLimit, startMs, log: line => lines.push(line),
  tool: async args => {
    asked.push(args.map(a => a.replaceAll(`${dir}/`, '')))
    if (fails === args[0] || fails === `${args[0]} ${args.at(-1)}` || (args[0] === 'state' && args.slice(1).some(f => !fs.existsSync(f)))) throw new Error(`${args[0]}: Input/output error`)
    // containerd's folder is on another disk
    if (args[0] === 'state') return args.slice(1).map(f => `${f.includes('containerd') ? '8:2' : '8:1'} ${on ? 'on' : 'off'} ${numbers.get(f) ?? 0}\n`).join('')
    if (args[0] === 'number' || args[0] === 'anew') args.slice(2).forEach(folder => numbers.set(folder, args[1]))
    if (args[0] === 'anew') uses = usesAfter ?? uses
    if (args[0] === 'anew') return `numbered 9, had it 0, made anew 0, left as they were 0, gone meanwhile 0, failed ${left}\n`
    if (args[0] === 'use') return args[1].includes('containerd') ? args.slice(2).map(n => `${n} 0 0\n`).join('') : uses
    if (args[0] === 'taken') return taken.map(n => `${n}\n`).join('')
    if (args[0] !== 'find') return ''
    const [, file, folder, sub] = args
    return !fs.existsSync(folder) ? '' : fs.readdirSync(folder).filter(d => fs.existsSync(`${folder}/${d}/${sub}/${file}`)).map(d => `${folder}/${d}/${sub}\n`).join('')
  },
})
const listed = () => JSON.parse(fs.readFileSync(at('numbers.json'), 'utf8')) as Listed
const did = (what: string) => asked.filter(a => a[0] === what).map(a => a.slice(1))
const container = (more: object = {}) => ({ sandbox: 'p9m-a', container: ID, folder: 'someone/p9m-a', mark: MARK, limit: null, ...more })

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-quota-')).replaceAll('\\', '/')
  asked = []; on = true; taken = []; fails = null; numbers = new Map(); uses = ''; usesAfter = null; lines = []; left = 0
  make('docker/volumes/p9m-a_docker_data/_data', `docker/containers/${ID}`, 'containerd', 'sandboxes/someone/p9m-a/ssh-host-keys')
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('a new sandbox', () => {
  it('gets a number, and its limit on each disk before anything has the number: bytes, and a file for each 8 KB', async () => {
    const q = quota()
    expect(await q.call('sandbox', { sandbox: 'p9m-a', fresh: true })).toEqual({ limited: true })
    expect(did('limit')).toEqual([['docker/volumes', `1000000:${20 * 1024 * 1024}:2621440`], ['containerd', `1000000:${20 * 1024 * 1024}:2621440`]])
    expect(listed()).toEqual({ hard: true, why: null, sandboxes: { 'p9m-a': { id: FIRST_NUMBER, limit: null, held: { bytes: 20 * GB, files: 2_621_440 }, containers: [] } } })
    // Asked again, it keeps it
    await q.call('sandbox', { sandbox: 'p9m-a', fresh: false })
    await q.call('sandbox', { sandbox: 'p9m-b', fresh: true })
    expect(Object.values(listed().sandboxes).map(e => e.id)).toEqual([FIRST_NUMBER, FIRST_NUMBER + 1])
  })
  it('never one that something on a disk has, though the list is lost', async () => {
    taken = [FIRST_NUMBER, FIRST_NUMBER + 7]
    await quota().call('sandbox', { sandbox: 'p9m-a', fresh: true })
    expect(listed().sandboxes['p9m-a'].id).toBe(FIRST_NUMBER + 8)
  })
  it('two at once get two numbers', async () => {
    const q = quota()
    await Promise.all(['p9m-a', 'p9m-b', 'p9m-c'].map(sandbox => q.call('sandbox', { sandbox, fresh: true })))
    expect(new Set(Object.values(listed().sandboxes).map(e => e.id)).size).toBe(3)
  })
  it('one that has data already, or on a disk without quotas, gets none', async () => {
    const q = quota()
    expect(await q.call('sandbox', { sandbox: 'p9m-a', fresh: false })).toEqual({ limited: false })
    on = false
    expect(await q.call('sandbox', { sandbox: 'p9m-a', fresh: true })).toEqual({ limited: false })
    expect(listed()).toEqual({ hard: false, why: "the disk with Docker's data has no project quotas", sandboxes: {} })
    expect([did('limit'), did('number')]).toEqual([[], []])
  })
  it('is not in the list when its limit could not be set', async () => {
    fails = 'limit'
    const q = quota()
    await expect(q.call('sandbox', { sandbox: 'p9m-a', fresh: true })).rejects.toThrow('Input/output error')
    expect(q.list().sandboxes).toEqual({})
    fails = null
    expect(await q.call('sandbox', { sandbox: 'p9m-a', fresh: true })).toEqual({ limited: true })
  })
})

describe('its volumes and its container', () => {
  it('a volume is numbered under its own name only', async () => {
    const q = quota()
    expect(await q.call('volume', { sandbox: 'p9m-a', volume: 'p9m-a_docker_data' })).toEqual({ limited: false })
    await q.call('sandbox', { sandbox: 'p9m-a', fresh: true })
    expect(await q.call('volume', { sandbox: 'p9m-a', volume: 'p9m-a_docker_data' })).toEqual({ limited: true })
    expect(did('number')).toEqual([['1000000', 'docker/volumes/p9m-a_docker_data/_data']])
    for (const volume of ['p9m-b_docker_data', 'p9m-ab', 'registry_data']) await expect(q.call('volume', { sandbox: 'p9m-a', volume }), volume).rejects.toThrow("not that sandbox's")
    await expect(q.call('volume', { sandbox: 'p9m-a', volume: 'p9m-a_gone' })).rejects.toThrow('p9m-a_gone/_data is not where it should be')
    for (const volume of ['../p9m-a_x', 'p9m-a_/../x', '', '.p9m-a_x']) await expect(q.call('volume', { sandbox: 'p9m-a', volume }), volume).rejects.toThrow('not a volume')
  })
  it.each([
    ['the overlay2 store', 'docker/overlay2/abc', 'diff'],
    ["containerd's", `containerd/${SNAPSHOTS}/42`, 'fs'],
    ["that of a containerd that Docker started", `docker/containerd/daemon/${SNAPSHOTS}/42`, 'fs'],
  ])('a container: the files it writes in %s, by the mark in its /, which is taken away', async (_, layer, sub) => {
    make(`${layer}/${sub}`, `${layer}/work`, `docker/overlay2/other/diff`, `containerd/${SNAPSHOTS}/7/fs`)
    fs.writeFileSync(at(`${layer}/${sub}/${MARK}`), '')
    const q = quota()
    await q.call('sandbox', { sandbox: 'p9m-a', fresh: true })
    expect(await q.call('container', container())).toEqual({ limited: true })
    expect(did('number')).toEqual([['1000000', `docker/containers/${ID}`, `${layer}/work`, `${layer}/work-sysbox`, `${layer}/${sub}`, 'sandboxes/someone/p9m-a/ssh-host-keys']])
    // Sysbox makes this one itself, at the first start: it is there before, with the number
    expect(fs.statSync(at(`${layer}/work-sysbox`)).isDirectory()).toBe(true)
    expect(fs.existsSync(at(`${layer}/${sub}/${MARK}`))).toBe(false)
    expect(listed().sandboxes['p9m-a'].containers).toEqual([ID])
  })
  it("the admin's limit for it comes before its data, and stays", async () => {
    make('docker/overlay2/abc/diff', 'docker/overlay2/abc/work')
    fs.writeFileSync(at(`docker/overlay2/abc/diff/${MARK}`), '')
    const q = quota()
    await q.call('sandbox', { sandbox: 'p9m-a', fresh: true })
    asked = []
    await q.call('container', container({ limit: 5 * GB }))
    expect(asked.map(a => a[0]).filter(a => a === 'limit' || a === 'number')).toEqual(['limit', 'limit', 'number'])
    expect(did('limit')[0][1]).toBe(`1000000:${5 * 1024 * 1024}:655360`)
    expect(listed().sandboxes['p9m-a'].limit).toBe(5 * GB)
  })
  it('a volume of it whose number was not set when it was made gets it with the container', async () => {
    make('docker/overlay2/abc/diff', 'docker/overlay2/abc/work', 'docker/volumes/p9m-a_sandbox_opt/_data')
    fs.writeFileSync(at(`docker/overlay2/abc/diff/${MARK}`), '')
    const q = quota()
    await q.call('sandbox', { sandbox: 'p9m-a', fresh: true })
    await q.call('volume', { sandbox: 'p9m-a', volume: 'p9m-a_docker_data' })
    asked = []
    await q.call('container', container({ volumes: ['p9m-a_docker_data', 'p9m-a_sandbox_opt'] }))
    expect(did('number')[0].filter(f => f.includes('/volumes/'))).toEqual(['docker/volumes/p9m-a_sandbox_opt/_data'])
    // Nor are the SSH host keys gone through again with the next container
    fs.writeFileSync(at(`docker/overlay2/abc/diff/${MARK}`), '')
    asked = []
    await q.call('container', container({ volumes: ['p9m-a_docker_data', 'p9m-a_sandbox_opt'] }))
    expect(did('number')).toEqual([['1000000', `docker/containers/${ID}`, 'docker/overlay2/abc/work', 'docker/overlay2/abc/work-sysbox', 'docker/overlay2/abc/diff']])
    for (const volumes of [['p9m-b_docker_data'], ['../x'], 'p9m-a_x', [5]]) await expect(q.call('container', container({ volumes })), String(volumes)).rejects.toThrow(/not that sandbox's|not volumes/)
  })
  it('looks at all of its folders at once: each run of the tool is one more that its start may wait for', async () => {
    const volumes = ['docker_data', 'sandbox_opt', 'sandbox_root'].map(v => `p9m-a_${v}`)
    make('docker/overlay2/abc/diff', 'docker/overlay2/abc/work', ...volumes.map(v => `docker/volumes/${v}/_data`))
    fs.writeFileSync(at(`docker/overlay2/abc/diff/${MARK}`), '')
    const q = quota()
    await q.call('sandbox', { sandbox: 'p9m-a', fresh: true })
    // Whether limits hold; the disks for its number; and again for its limit
    expect(did('state')).toEqual([['docker/volumes'], ...Array(2).fill(['docker/volumes', 'containerd', 'sandboxes'])])
    for (const volume of volumes) await q.call('volume', { sandbox: 'p9m-a', volume })
    asked = []
    await q.call('container', container({ volumes }))
    expect(did('state')).toEqual([
      [`docker/containers/${ID}`, 'docker/overlay2/abc/work', 'docker/overlay2/abc/work-sysbox', 'docker/overlay2/abc/diff', ...volumes.map(v => `docker/volumes/${v}/_data`), 'sandboxes/someone/p9m-a/ssh-host-keys'],
      ['docker/volumes', 'containerd', 'sandboxes'],
    ])
    expect(did('number')).toHaveLength(1)
  })
  it('is not done when its files are nowhere, or could not be numbered', async () => {
    const q = quota()
    await q.call('sandbox', { sandbox: 'p9m-a', fresh: true })
    await expect(q.call('container', container())).rejects.toThrow("a container's files were not found")
    make('docker/overlay2/abc/diff', 'docker/overlay2/abc/work')
    fs.writeFileSync(at(`docker/overlay2/abc/diff/${MARK}`), '')
    fails = 'number'
    await expect(q.call('container', container())).rejects.toThrow('Input/output error')
    expect(listed().sandboxes['p9m-a'].containers).toEqual([])
  })
  it('a call that is not in order is refused, whoever sends it', async () => {
    const q = quota()
    await q.call('sandbox', { sandbox: 'p9m-a', fresh: true })
    for (const [bad, said] of [[{ sandbox: '../x' }, 'sandbox'], [{ container: 'abc' }, 'container'], [{ folder: '../x' }, 'folder'], [{ folder: 'a/b/c' }, 'folder'], [{ folder: './p9m-a' }, 'folder'], [{ folder: 'a/..' }, 'folder'],
      [{ mark: 'etc' }, 'mark'], [{ mark: `../${MARK}` }, 'mark'], [{ limit: -1 }, 'limit'], [{ limit: '5' }, 'limit'], [{ limit: 0 }, 'limit']] as const) await expect(q.call('container', container(bad)), JSON.stringify(bad)).rejects.toThrow(`not a ${said}`)
    await expect(q.call('stop', { sandbox: 'p9m-a' })).rejects.toThrow('no such call')
  })
})

describe('its start', () => {
  it('sets every limit again, the default ones as SANDBOX_DISK is now', async () => {
    fs.writeFileSync(at('numbers.json'), JSON.stringify({ hard: true, why: null, sandboxes: { 'p9m-a': { id: 1000000, limit: null, containers: [] }, 'p9m-b': { id: 1000001, limit: GB / 2, containers: [] } } }))
    make('docker/volumes/p9m-b_docker_data')
    await quota(GB).start()
    expect(did('limit')).toEqual(['docker/volumes', 'containerd'].map(disk => [disk, '1000000:1048576:131072', '1000001:524288:65536']))
  })
  it('forgets those that were removed while it did not run, and names those that wait for their next start', async () => {
    fs.writeFileSync(at('numbers.json'), JSON.stringify({ hard: true, why: null, sandboxes: { 'p9m-b': { id: 1000001, limit: null, containers: [] } } }))
    await quota().start()
    expect([listed().sandboxes, did('limit')[0]]).toEqual([{}, ['docker/volumes', '1000001:0:0']])
    expect(lines.at(-1)).toBe('made before there were limits, they get theirs at their next start: p9m-a')
  })
  it('leaves a list behind where nothing can be limited too, with why', async () => {
    on = false
    await quota().start()
    expect(listed()).toMatchObject({ hard: false, sandboxes: {} })
    fs.rmSync(at('docker/volumes'), { recursive: true })
    await quota().start()
    expect(listed().why).toContain('DOCKER_ROOT')
  })
  // Those that started under 0.29.9 or 0.29.10. Without limits too: the kernel looks at the number alone
  it.each([true, false])("gives sysbox's work folder the number of the files beside it, where it has another (limits hold: %s)", async holds => {
    on = holds
    make('docker/overlay2/a/diff', 'docker/overlay2/a/work-sysbox', 'docker/overlay2/none/diff', 'docker/overlay2/none/work-sysbox', 'docker/overlay2/image/diff')
    make(`containerd/${SNAPSHOTS}/7/fs`, `containerd/${SNAPSHOTS}/7/work-sysbox`, `containerd/${SNAPSHOTS}/8/fs`, `containerd/${SNAPSHOTS}/8/work-sysbox`)
    for (const [folder, number] of [['docker/overlay2/a/diff', 1000003], [`containerd/${SNAPSHOTS}/7/fs`, 1000004], [`containerd/${SNAPSHOTS}/7/work-sysbox`, 1000004], [`containerd/${SNAPSHOTS}/8/fs`, 1000005]]) numbers.set(`${dir}/${folder}`, String(number))
    await quota().start()
    expect(did('number')).toEqual([['1000003', 'docker/overlay2/a/work-sysbox'], ['1000005', `containerd/${SNAPSHOTS}/8/work-sysbox`]])
    expect(lines).toContain("sysbox's work folder had no number, and has it now: 2 containers")
  })
  it('sets the limits also when that fails', async () => {
    fs.writeFileSync(at('numbers.json'), JSON.stringify({ hard: true, why: null, sandboxes: { 'p9m-a': { id: 1000000, limit: null, containers: [] } } }))
    make('docker/overlay2/a/diff', 'docker/overlay2/a/work-sysbox')
    numbers.set(`${dir}/docker/overlay2/a/diff`, '1000000'); fails = 'number'
    await quota(GB).start()
    expect(did('limit')[0]).toEqual(['docker/volumes', '1000000:1048576:131072'])
    expect(lines).toContain(`sysbox's work folder ${dir}/docker/overlay2/a/work-sysbox has no number until the next start of p9m-quota: number: Input/output error`)
  })
  it('one that cannot be numbered, or is removed meanwhile, leaves out no other', async () => {
    for (const c of ['a', 'b', 'c']) {
      make(`docker/overlay2/${c}/diff`, `docker/overlay2/${c}/work-sysbox`)
      numbers.set(`${dir}/docker/overlay2/${c}/diff`, '1000003')
    }
    // Its files go first when Docker removes a container
    fs.rmSync(at('docker/overlay2/a/diff'), { recursive: true })
    fails = `number ${dir}/docker/overlay2/b/work-sysbox`
    await quota().start()
    expect(did('number').map(n => n[1])).toEqual(['docker/overlay2/b/work-sysbox', 'docker/overlay2/c/work-sysbox'])
    expect(lines).toContain("sysbox's work folder had no number, and has it now: 1 container")
  })
  it('does not go on with a list it cannot read: numbers would be given twice', () => {
    fs.writeFileSync(at('numbers.json'), '{"sandboxes": ')
    expect(() => quota()).toThrow()
  })
})

describe('one from before there were limits', () => {
  const old = (more: object = {}) => container({ volumes: ['p9m-a_docker_data'], stopped: true, ...more })
  const held = () => did('limit').filter(a => a[0] === 'docker/volumes').map(a => a[1])
  beforeEach(() => make('docker/overlay2/abc/diff', 'docker/overlay2/abc/work'))
  const marked = () => fs.writeFileSync(at(`docker/overlay2/abc/diff/${MARK}`), '')

  it('gets its number, for all it has, and then its limit', async () => {
    const q = quota()
    marked(); uses = `1000000 ${5 * GB} 1000\n`
    // Asked for by name only, it has none: nothing says yet that it is stopped
    expect(await q.call('sandbox', { sandbox: 'p9m-a', fresh: false })).toEqual({ limited: false })
    expect(await q.call('container', old())).toEqual({ limited: true })
    expect(did('anew')).toEqual([['1000000', `docker/containers/${ID}`, 'docker/overlay2/abc/work', 'docker/overlay2/abc/work-sysbox', 'docker/overlay2/abc/diff', 'docker/volumes/p9m-a_docker_data/_data', 'sandboxes/someone/p9m-a/ssh-host-keys']])
    expect(asked.map(a => a[0]).lastIndexOf('anew')).toBeLessThan(asked.map(a => a[0]).indexOf('limit'))
    expect(held()).toEqual(['1000000:20971520:2621440'])
    expect(listed().sandboxes['p9m-a']).toEqual({ id: FIRST_NUMBER, limit: null, held: { bytes: 20 * GB, files: 2_621_440 }, containers: [ID] })
  })
  it('not while it runs', async () => {
    marked()
    expect(await quota().call('container', old({ stopped: false }))).toEqual({ limited: false })
    expect([did('anew'), did('limit'), fs.existsSync(at(`docker/overlay2/abc/diff/${MARK}`))]).toEqual([[], [], false])
  })
  it('when that did not come to its end, it is gone through again at the next start', async () => {
    const q = quota()
    await q.start()
    marked(); fails = 'anew'
    await expect(q.call('container', old())).rejects.toThrow('Input/output error')
    expect([listed().sandboxes['p9m-a'], did('limit')]).toEqual([{ id: FIRST_NUMBER, limit: null, held: null, containers: [], unfinished: true }, []])
    // Nor does a restart of p9m-quota, or a start it is asked about, take it for one that has a limit
    await quota().start()
    expect([did('limit'), await q.call('start', { sandbox: 'p9m-a' })]).toEqual([[], { limited: false }])
    marked(); fails = null
    await q.call('container', old())
    expect([did('anew').length, listed().sandboxes['p9m-a'].containers]).toEqual([2, [ID]])
  })
  it('with a few files that could not get it, the rest is held, and the next start goes through all again', async () => {
    const q = quota()
    await q.start()
    marked(); left = 2; uses = `1000000 ${30 * GB} 1000\n`
    expect(await q.call('container', old())).toEqual({ limited: true })
    expect(listed().sandboxes['p9m-a']).toMatchObject({ held: { bytes: 31 * GB }, containers: [ID], unfinished: true })
    expect(lines.at(-1)).toContain('without some of its files until its next start')
    // A restart of p9m-quota sets its limit too. More is counted now: it is not held to what it had
    asked = []
    const next = quota()
    await next.start()
    expect(held()).toEqual([`1000000:${31 * GB / 1024}:2621440`])
    marked(); left = 0; usesAfter = `1000000 ${40 * GB} 1000\n`
    await next.call('container', old())
    expect(listed().sandboxes['p9m-a']).toEqual({ id: FIRST_NUMBER, limit: null, held: { bytes: 41 * GB, files: 2_621_440 }, containers: [ID] })
  })
  it('... and gets no more room by it, however often that is, though it fills what it has', async () => {
    const q = quota(), start = async (bytes: number, files: number) => {
      marked(); uses = `1000000 ${bytes} ${files}\n`
      await q.call('container', old())
      return listed().sandboxes['p9m-a']
    }
    await q.start()
    left = 1
    const held = { bytes: 31 * GB, files: 9_000_000 + 131_072 }
    expect(await start(30 * GB, 9_000_000)).toMatchObject({ held, unfinished: true })
    expect(await start(held.bytes, held.files)).toMatchObject({ held, unfinished: true })
    expect(await start(held.bytes, held.files)).toMatchObject({ held, unfinished: true })
  })
  it('is not in the list before its files are gone through: docker-filter would not start it any more', async () => {
    const q = quota()
    await q.start()
    marked()
    await expect(q.call('container', old({ volumes: ['p9m-a_gone'] }))).rejects.toThrow('p9m-a_gone/_data is not where it should be')
    expect([listed().sandboxes, did('anew')]).toEqual([{}, []])
  })
  it('one that uses more than its limit gets 1 GB more than it uses, and less when it uses less', async () => {
    const q = quota()
    await q.start()
    marked(); uses = `1000000 ${50 * GB} 9000000\n`
    await q.call('container', old())
    const start = async (bytes: number, files: number) => { uses = `1000000 ${bytes} ${files}\n`; asked = []; await q.call('start', { sandbox: 'p9m-a' }); return held() }
    expect(held()).toEqual([`1000000:${51 * GB / 1024}:${9_000_000 + 131_072}`])
    // It never gets more by filling what it has: only the little for its start
    expect(await start(51 * GB, 9_000_000)).toEqual([`1000000:${51 * GB / 1024}:${9_000_000 + 131_072}`, `1000000:${51 * GB / 1024 + 100 * 1024}:${9_000_000 + 131_072}`])
    expect(await start(30 * GB, 5)).toEqual([`1000000:${31 * GB / 1024}:2621440`])
    expect(await start(19 * GB, 5)).toEqual(['1000000:20971520:2621440'])
    expect(await start(19 * GB, 5)).toEqual([])
  })
})

describe('a limit that the admin changes', () => {
  const limit = async (q: ReturnType<typeof quota>, gb: number | null) => {
    expect(await q.call('limit', { sandbox: 'p9m-a', limit: gb === null ? null : gb * GB })).toEqual({ limited: true })
    return listed().sandboxes['p9m-a'].held!.bytes / GB
  }
  it('holds at once, on both disks; null is the default again', async () => {
    const q = quota()
    await q.call('sandbox', { sandbox: 'p9m-a', fresh: true })
    asked = []
    expect(await limit(q, 30)).toBe(30)
    expect(did('limit')).toEqual([['docker/volumes', '1000000:31457280:3932160'], ['containerd', '1000000:31457280:3932160']])
    expect(listed().sandboxes['p9m-a'].limit).toBe(30 * GB)
    expect(await limit(q, null)).toBe(20)
    expect(listed().sandboxes['p9m-a'].limit).toBeNull()
  })
  it('lowered below what the sandbox uses it leaves it 1 GB more than that, and not more than it had', async () => {
    const q = quota()
    await q.call('sandbox', { sandbox: 'p9m-a', fresh: true })
    uses = `1000000 ${10 * GB} 5\n`
    expect([await limit(q, 15), await limit(q, 5)]).toEqual([15, 11])
    uses = `1000000 ${11 * GB} 5\n`
    expect([await limit(q, 4), await limit(q, 40)]).toEqual([11, 40])
  })
  it('stays when the container from before is started again, and a new container brings its own', async () => {
    const q = quota(), start = async (id: string, gb: number) => {
      make('docker/overlay2/abc/diff', 'docker/overlay2/abc/work', `docker/containers/${id}`)
      fs.writeFileSync(at(`docker/overlay2/abc/diff/${MARK}`), '')
      await q.call('container', container({ container: id, limit: gb * GB }))
      return listed().sandboxes['p9m-a'].limit! / GB
    }
    await q.call('sandbox', { sandbox: 'p9m-a', fresh: true })
    expect(await start(ID, 15)).toBe(15)
    await limit(q, 30)
    expect([await start(ID, 15), await start('b'.repeat(64), 40)]).toEqual([30, 40])
  })
  it('is not changed when the disk refuses it, nor for one without a number', async () => {
    const q = quota()
    await q.call('sandbox', { sandbox: 'p9m-a', fresh: true })
    fails = 'limit'
    await expect(q.call('limit', { sandbox: 'p9m-a', limit: 30 * GB })).rejects.toThrow('Input/output error')
    expect(listed().sandboxes['p9m-a']).toMatchObject({ limit: null, held: { bytes: 20 * GB } })
    expect(await q.call('limit', { sandbox: 'p9m-old', limit: 30 * GB })).toEqual({ limited: false })
    for (const bad of [0, -1, 1.5, '30g']) await expect(q.call('limit', { sandbox: 'p9m-a', limit: bad })).rejects.toThrow('not a limit')
  })
})

describe('what they use', () => {
  it('is said of all in the list, the larger of the two disks, with what holds them', async () => {
    const q = quota()
    await q.call('sandbox', { sandbox: 'p9m-a', fresh: true })
    await q.call('sandbox', { sandbox: 'p9m-b', fresh: true })
    uses = `1000000 ${3 * GB} 7\n1000001 0 0\n`
    const held = { bytes: 20 * GB, files: 2_621_440 }
    expect(await q.call('uses', {})).toEqual({ hard: true, why: null, sandboxes: { 'p9m-a': { used: { bytes: 3 * GB, files: 7 }, limit: null, held }, 'p9m-b': { used: { bytes: 0, files: 0 }, limit: null, held } } })
  })
  it('nothing where the disk has no quotas', async () => {
    on = false
    const q = quota()
    await q.call('sandbox', { sandbox: 'p9m-a', fresh: true })
    expect(await q.call('uses', {})).toEqual({ hard: false, why: "the disk with Docker's data has no project quotas", sandboxes: {} })
  })
})

describe('a removed one', () => {
  it('is out of the list, without a limit, once its last volume is gone', async () => {
    const q = quota()
    await q.call('sandbox', { sandbox: 'p9m-a', fresh: true })
    expect(await q.call('gone', { sandbox: 'p9m-a' })).toEqual({ freed: false })
    fs.rmSync(at('docker/volumes/p9m-a_docker_data'), { recursive: true })
    asked = []
    expect(await q.call('gone', { sandbox: 'p9m-a' })).toEqual({ freed: true })
    expect([listed().sandboxes, did('limit')]).toEqual([{}, [['docker/volumes', '1000000:0:0'], ['containerd', '1000000:0:0']]])
    expect(await q.call('gone', { sandbox: 'p9m-a' })).toEqual({ freed: false })
  })
})

describe('the start of a full one', () => {
  const MB = 1024 ** 2, limits = () => did('limit').filter(a => a[0] === 'docker/volumes').map(a => a[1])
  it.each([
    ['with room left', 19 * GB, 5, null],
    ['full', 20 * GB, 5, `1000000:${20 * GB / 1024 + 100 * 1024}:2621440`],
    ['with too many files', GB, 2_621_440, `1000000:${20 * GB / 1024}:${2_621_440 + 12_800}`],
    ['near what a start may ever give', 21 * GB - MB, 5, `1000000:${21 * GB / 1024}:2621440`],
    ['far above its limit, which was lowered', 50 * GB, 5, `1000000:${21 * GB / 1024}:2621440`],
  ])('%s', async (_, bytes, files, more) => {
    const q = quota(20 * GB, 50)
    await q.call('sandbox', { sandbox: 'p9m-a', fresh: true })
    asked = []; uses = `1000000 ${bytes} ${files}\n`
    expect(await q.call('start', { sandbox: 'p9m-a' })).toEqual({ limited: true })
    expect(limits()).toEqual(more ? [more] : [])
    // And back, in the list it never changed
    await expect.poll(limits).toEqual(more ? [more, '1000000:20971520:2621440'] : [])
    expect(listed().sandboxes['p9m-a'].limit).toBeNull()
  })
  it('one started again meanwhile keeps its room for the whole time', async () => {
    const q = quota(20 * GB, 400)
    await q.call('sandbox', { sandbox: 'p9m-a', fresh: true })
    asked = []; uses = `1000000 ${20 * GB} 5\n`
    await q.call('start', { sandbox: 'p9m-a' })
    await new Promise(r => setTimeout(r, 200))
    await q.call('start', { sandbox: 'p9m-a' })
    await new Promise(r => setTimeout(r, 300))
    expect(limits().length).toBe(2)
    await expect.poll(limits).toHaveLength(3)
  })
  it('after a restart of the server Docker starts them by itself: those that are full have the room', async () => {
    const held = { bytes: 20 * GB, files: 2_621_440 }
    fs.writeFileSync(at('numbers.json'), JSON.stringify({ hard: true, why: null, sandboxes: { 'p9m-a': { id: 1000000, limit: null, held, containers: [] }, 'p9m-b': { id: 1000001, limit: null, held, containers: [] } } }))
    make('docker/volumes/p9m-b_docker_data')
    uses = `1000000 5 5\n1000001 ${20 * GB} 5\n`
    await quota().start()
    expect(limits()).toEqual(['1000000:20971520:2621440', `1000001:${20 * GB / 1024 + 100 * 1024}:2621440`])
  })
  it('none that is not in the list', async () => expect(await quota().call('start', { sandbox: 'p9m-old' })).toEqual({ limited: false }))
})

describe('over its socket', () => {
  const ask = (port: number, method: string, url: string, body: string) => new Promise<[number, unknown]>((resolve, reject) => {
    const req = http.request({ port, method, path: url }, res => { let t = ''; res.on('data', d => { t += d }); res.on('end', () => resolve([res.statusCode!, JSON.parse(t)])) })
    req.on('error', reject); req.end(body)
  })
  it('answers in JSON: what was done, or why not', async () => {
    const lines: string[] = [], server = quotaServer(quota(), l => lines.push(l)).listen(0, '127.0.0.1')
    await new Promise(r => server.once('listening', r))
    const port = (server.address() as { port: number }).port
    try {
      expect(await ask(port, 'POST', '/sandbox', '{"sandbox":"p9m-a","fresh":true}')).toEqual([200, { limited: true }])
      expect(await ask(port, 'POST', '/volume', '{"sandbox":"p9m-a","volume":"x_y"}')).toEqual([400, { error: "this volume is not that sandbox's" }])
      expect((await ask(port, 'POST', '/volume', '[]'))[0]).toBe(400)
      expect((await ask(port, 'GET', '/sandbox', ''))[0]).toBe(400)
      expect((await ask(port, 'POST', '/sandbox', `{"x":"${'a'.repeat(20_000)}"}`))[1]).toEqual({ error: 'too long' })
      fails = 'number'
      expect((await ask(port, 'POST', '/volume', '{"sandbox":"p9m-a","volume":"p9m-a_docker_data"}'))).toEqual([500, { error: 'number: Input/output error' }])
      expect(lines.at(-1)).toBe('/volume: number: Input/output error')
    } finally { server.close() }
  })
})
