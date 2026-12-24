import { beforeEach, describe, expect, it, vi } from 'vitest'

interface M { Type: string; Name?: string; Source?: string; Destination: string }
interface C { service: string; state: string; error: string; mounts: M[] }
const all = vi.hoisted(() => new Map<string, unknown[]>()) as unknown as Map<string, C[]>
const docker = vi.hoisted(() => ({ down: false, fails: 0, stackFails: 0, own: 'copy' as string | undefined }))
vi.mock('../../../services/docker', () => ({ containersByProject: async () => { if (docker.down || docker.fails-- > 0) throw new Error('connect ENOENT'); return all } }))
vi.mock('../../../services/executor/ownFolders', () => ({ ownStack: async () => { if (docker.stackFails-- > 0) throw new Error('connect ENOENT'); return docker.own } }))
const dirs = vi.hoisted(() => ({ names: ['p9m-a', 'p9m-b'] }))
vi.mock('../../../services/sandboxPaths', async orig => ({ ...(await orig<object>()), listSandboxDirs: () => [], allSandboxDirs: () => dirs.names.map(name => ({ name, dir: `/opt/sandboxes/Pool/${name}`, nobodys: true })) }))

import { heldElsewhere, noRoundBeside } from '../../../services/executor/otherInstall'
import { clearProblem, moveProblem, notMovedWhy } from '../../../services/executor/moveState'

const bind = (Source: string, Destination: string): M => ({ Type: 'bind', Source, Destination })
const stack = (folder: string, state = 'running', services = ['p9m-executor', 'docker-filter']): C[] =>
  services.map(service => ({ service, state, error: '', mounts: [bind(`${folder}/opt/sandboxes`, '/opt/sandboxes')] }))
const old = (folder: string, name: string): C[] => [{ service: 'sandbox', state: 'running', error: '', mounts: [bind(`${folder}/opt/sandboxes/admin/${name}/inner`, '/inner')] }]
const made = (project: string): C[] => [{ service: 'sandbox', state: 'exited', error: '', mounts: [{ Type: 'volume', Name: `${project}_sandboxes`, Source: `/var/lib/docker/volumes/${project}_sandboxes/_data`, Destination: '/inner' }] }]
let said = ''
beforeEach(() => {
  all.clear(); docker.down = false; docker.fails = 0; docker.stackFails = 0; docker.own = 'copy'; said = ''
  all.set('copy', stack('/srv/copy'))
  for (const n of dirs.names) clearProblem(n)
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { said += `${a.join(' ')}\n` })
})

describe('a copied install beside the running original', () => {
  it.each([
    ['its containers from 0.25, with paths of the host', old('/srv/p9m', 'p9m-a')],
    ['its containers of this version, on its volume', made('p9m')],
    ['on Docker Desktop, whose names for one folder differ', old('/run/desktop/mnt/host/c/p9m', 'p9m-a'), 'C:/p9m'],
  ])('%s: no round, said to the admin and at the sandbox', async (_what, list, folder = '/srv/p9m') => {
    all.set('p9m', stack(folder)); all.set('p9m-a', list)
    const why = await noRoundBeside()
    expect(why).toMatch(/p9m-a.*compose project p9m\b/)
    expect(why).toMatch(/docker compose -p p9m stop/); expect(why).toMatch(/SANDBOX_PREFIX/)
    expect(moveProblem('p9m-a')).toMatch(/another Purgatorium/); expect(moveProblem('p9m-a')).not.toContain('compose project')
    expect(notMovedWhy('p9m-a')).not.toBeNull() // not put into deep sleep, its settings not changed
    expect(moveProblem('p9m-b')).toBeNull()
  })
  it('also when only its docker-filter runs, or it is an older one with neither', async () => {
    all.set('p9m-a', old('/srv/p9m', 'p9m-a'))
    all.set('p9m', [...stack('/srv/p9m', 'exited', ['p9m-executor']), ...stack('/srv/p9m', 'running', ['docker-filter'])])
    expect(await noRoundBeside()).not.toBeNull()
    all.set('p9m', stack('/srv/p9m', 'running', ['p9m']))
    expect(await noRoundBeside()).not.toBeNull()
  })
})

describe('goes on as ever', () => {
  it.each<[string, () => void]>([
    ['the only one here', () => { all.set('p9m-a', old('/srv/copy', 'p9m-a')) }],
    ['renamed: the old stack is gone, or does not run', () => { all.set('p9m-a', made('p9m')) }],
    ['renamed: the old stack is stopped', () => { all.set('p9m', stack('/srv/copy', 'exited')); all.set('p9m-a', made('p9m')) }],
    ['moved, with another install beside it whose sandboxes are others', () => { all.set('other', stack('/srv/other')); all.set('p9m-a', old('/srv/p9m', 'p9m-a')); all.set('x-c', old('/srv/other', 'x-c')) }],
    ['a folder whose name only begins the same', () => { all.set('other', stack('/srv/co')); all.set('p9m-a', old('/srv/copy', 'p9m-a')) }],
    ['a project of the user with a service of that name', () => { all.set('mine', [{ service: 'p9m', state: 'running', error: '', mounts: [bind('/srv/p9m', '/data')] }]); all.set('p9m-a', old('/srv/p9m', 'p9m-a')) }],
    ['not started by compose: no name to tell itself by', () => { docker.own = undefined; all.set('p9m', stack('/srv/p9m')); all.set('p9m-a', made('p9m')) }],
  ])('%s', async (_what, put) => { put(); expect(await noRoundBeside()).toBeNull(); expect(moveProblem('p9m-a')).toBeNull() })
  it('Docker does not say: no round, since it could be so', async () => {
    docker.down = true
    expect(await noRoundBeside(0)).toMatch(/connect ENOENT/)
  })
  it('Docker does not say at first: asked again, since without an answer no backup is made either', async () => {
    docker.fails = 2; docker.stackFails = 2; all.set('p9m-a', old('/srv/copy', 'p9m-a'))
    expect(await noRoundBeside(0)).toBeNull()
  })
})

it('names whose they are', () => {
  all.set('p9m', stack('/srv/p9m')); all.set('p9m-a', old('/srv/p9m', 'p9m-a')); all.set('p9m-b', old('/srv/copy', 'p9m-b'))
  expect(heldElsewhere(all as never, 'copy', ['p9m-a', 'p9m-b', 'p9m-none'])).toEqual(new Map([['p9m-a', 'p9m']]))
})
