import { describe, it, expect, vi } from 'vitest'
vi.mock('../../services/sandboxPaths', () => ({ sandboxesDir: () => '/opt/sandboxes' }))
import { assertNoDiskIn } from '../../services/diskInFolder'

const DIR = '/opt/sandboxes/ann@x/p9m-a'
const check = (...at: string[]) => () => assertNoDiskIn(DIR, () => ['/', '/opt/sandboxes', ...at].map(p => `1 1 8:1 / ${p} rw - ext4 /dev/x rw`).join('\n'))

// The volume of opt/sandboxes and a subpath of it are plain binds: Docker shows no disk below them, and says nothing
describe('a disk mounted in opt/sandboxes, which containers and backups would not see', () => {
  it.each([DIR, `${DIR}/inner`, `${DIR}/certs/a\\040b`, '/opt/sandboxes/ann@x'])('%s: refused, named', at => {
    expect(check(at)).toThrow(`opt/sandboxes/${at.slice('/opt/sandboxes/'.length).replace('\\040', ' ')}`)
  })
  it('elsewhere: nothing, nor below system/, which is mounted by its path', () => {
    expect(check('/opt/sandboxes/ann@x/p9m-ab', '/opt/sandboxes/bob', '/opt/sandboxes/ann', `${DIR}/system/usr/upper`, '/opt')).not.toThrow()
  })
  it('no list of mounts (not Linux): nothing', () => { expect(() => assertNoDiskIn(DIR, () => { throw new Error('ENOENT') })).not.toThrow() })
})
