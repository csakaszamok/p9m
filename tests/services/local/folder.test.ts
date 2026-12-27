import { describe, expect, it } from 'vitest'
import { cleanPath } from '../../../services/hostMounts'
import { isSource, mountSource, refusedFolder, sameFolder } from '../../../services/local/folder'

const WIN = { home: 'C:\\Users\\anna', p9m: 'C:\\Users\\anna\\p9m' }
const MAC = { home: '/Users/anna', p9m: '/Users/anna/p9m' }
const LINUX = { home: '/home/anna', p9m: '/home/anna/p9m' }

describe('mountSource: the folder as the daemon names it', () => {
  it.each([
    ['windows', 'C:\\a\\b', '/run/desktop/mnt/host/c/a/b'],
    ['windows', 'd:/Projects/', '/run/desktop/mnt/host/d/Projects'],
    ['windows', "C:\\Users\\Kovács Éva\\it's # 5", "/run/desktop/mnt/host/c/Users/Kovács Éva/it's # 5"],
    ['macos', '/Users/anna/web shop', '/Users/anna/web shop'],
    ['linux', '/home/anna/projects/', '/home/anna/projects'],
  ] as const)('%s %s', (os, path, source) => expect(mountSource(os, path)).toBe(source))
})

describe('refusedFolder', () => {
  it.each([
    ['windows', WIN, "C:\\Users\\anna\\it's é"], ['windows', WIN, 'c:/projects/webshop'], ['windows', WIN, 'C:\\Users\\anna\\p9m2'], ['windows', WIN, 'C:\\Users\\anna\\.sshx'],
    ['macos', MAC, '/Users/anna/projects'], ['linux', LINUX, '/home/anna/projects'], ['linux', LINUX, '/home/anna/a # b'], ['linux', LINUX, '/srv/x'],
    // A project's own folder of that name holds no keys
    ['linux', LINUX, '/home/anna/projects/shop/.docker'],
    // Another case is another folder there
    ['linux', LINUX, '/home/anna/P9M'],
  ] as const)('%s takes %s %s', (os, o, path) => {
    expect(refusedFolder(os, path, o)).toBeNull()
    // Taken here is taken by the server, as it is written
    expect(cleanPath(mountSource(os, path))).toBe(mountSource(os, path))
  })

  it.each([
    ['a whole drive', 'windows', WIN, ['C:\\', 'c:/', 'D:\\', 'D:'], /whole drive/],
    ['/', 'linux', LINUX, ['/', '//'], /whole/],
    ['a name Docker Desktop has for a drive', 'linux', LINUX, ['/d', '/host_mnt/c/', '/mnt/host'], /whole drive/],
    ['the home itself', 'windows', WIN, ['C:\\Users\\anna', 'c:\\users\\ANNA\\', 'C:/Users/anna'], /home folder/],
    ['the home itself', 'macos', MAC, ['/Users/anna', '/users/Anna/'], /home folder/],
    ['the home itself', 'linux', LINUX, ['/home/anna', '/home/anna/'], /home folder/],
    ['above the home', 'windows', WIN, ['C:\\Users'], /holds your home folder/],
    ['above the home', 'linux', LINUX, ['/home'], /holds your home folder/],
    ["Purgatorium's own", 'windows', WIN, ['C:\\Users\\anna\\P9M', 'C:\\Users\\anna\\p9m\\data'], /Purgatorium/],
    ["Purgatorium's own", 'linux', LINUX, ['/home/anna/p9m', '/home/anna/p9m/opt/sandboxes'], /Purgatorium/],
    ["above Purgatorium's own", 'linux', { home: '/home/anna', p9m: '/data/tools/p9m' }, ['/data', '/data/tools'], /holds Purgatorium/],
    ['keys', 'windows', WIN, ['.ssh', '.aws', '.gnupg', '.docker', '.kube', '.SSH', '.ssh\\old'].map(d => `C:\\Users\\anna\\${d}`), /keys/],
    ['keys', 'macos', MAC, ['/Users/anna/.ssh', '/Users/anna/.Docker'], /keys/],
    ['keys', 'linux', LINUX, ['.ssh', '.aws', '.gnupg', '.docker', '.kube', '.kube/cache'].map(d => `/home/anna/${d}`), /keys/],
    ['another computer', 'windows', WIN, ['\\\\server\\share', '\\\\server\\share\\x', '//server/share', '\\\\wsl$\\Ubuntu\\home', '\\\\wsl.localhost\\Ubuntu\\home', '\\\\?\\C:\\a'], /drive letter/],
    ['no whole path', 'windows', WIN, ['projects', 'C:projects', '/home/anna/x', ''], /drive letter/],
    ['no whole path', 'linux', LINUX, ['projects', 'C:\\a', ''], /whole path/],
    ['a sign that .env or the list cannot hold', 'linux', LINUX, ['/srv/a,b', '/srv/$5', '/srv/a\\b', '/srv/a\nb', '/srv/a\x07'], /name has/],
    ['a sign that .env or the list cannot hold', 'windows', WIN, ['C:\\a,b', "C:\\it's $5"], /name has/],
    ['a space at its end, which the list drops', 'linux', LINUX, ['/srv/a '], /ends with/],
    ['.. in it', 'linux', LINUX, ['/home/anna/projects/..', '/srv/../home/anna'], /\.\./],
    ['a short or cut name of Windows, under which the home would not be known', 'windows', WIN, ['C:\\Users\\ANNA~1', 'C:\\Users\\anna.', 'C:\\Users\\anna \\x', 'C:\\Users\\.\\anna', 'C:\\Users\\..\\Users\\anna'], /full name/],
  ] as const)('%s, %s: refused, and says why', (_what, os, o, paths, why) => {
    for (const path of paths) expect(refusedFolder(os, path, o), JSON.stringify(path)).toMatch(why)
  })
})

it.each([
  ['windows', WIN, 'C:\\Users\\ANNA~1'], ['windows', WIN, 'C:\\Users\\x\\..\\anna'], ['windows', WIN, 'Users\\anna'], ['windows', WIN, 'C:\\Users\\\\anna'], ['windows', WIN, '\\\\server\\anna'], ['windows', WIN, 'C:\\Users\\anna.'],
  ['linux', LINUX, '/home/x/../anna'], ['linux', LINUX, 'anna'], ['linux', LINUX, '/home//anna'], ['linux', LINUX, '/home/./anna'], ['macos', MAC, '~'],
] as const)("%s: a home or an install folder that is not written whole is not compared with: %j refuses every folder", (os, o, odd) => {
  const path = os === 'windows' ? 'C:\\projects\\shop' : '/srv/shop'
  expect(refusedFolder(os, path, o)).toBeNull()
  for (const name of ['home', 'p9m'] as const) expect(refusedFolder(os, path, { ...o, [name]: odd }), name).toMatch(new RegExp(`^--${name}: .*whole`))
})

it('a home at / has its key folders too', () => {
  expect(refusedFolder('linux', '/.ssh', { home: '/', p9m: '/srv/p9m' })).toMatch(/keys/)
  expect(refusedFolder('linux', '/srv/shop', { home: '/', p9m: '/srv/p9m' })).toBeNull()
})

describe('sameFolder', () => {
  it('on Windows in any case and with either slash; elsewhere as written, but for a slash at the end', () => {
    expect(sameFolder('windows', 'C:\\Projects\\', 'c:\\projects')).toBe(true)
    expect(sameFolder('windows', 'C:/Projects', 'c:\\projects')).toBe(true)
    expect(sameFolder('windows', 'C:\\Projects', 'C:\\Projects2')).toBe(false)
    expect(sameFolder('linux', '/srv/Projects/', '/srv/Projects')).toBe(true)
    expect(sameFolder('linux', '/srv/Projects', '/srv/projects')).toBe(false)
    expect(sameFolder('macos', '/srv/Projects', '/srv/projects')).toBe(false)
  })
})

it('isSource: what mountSource gives, and no whole drive or /', () => {
  for (const s of ['/run/desktop/mnt/host/c/a', '/mnt', '/mnt/data', '/d/shop', '/host_mnt/c/a', "/home/anna/it's é # 1"]) expect(isSource(s), s).toBe(true)
  for (const s of ['', '/', '/run/desktop/mnt/host/c', '/run/desktop/mnt/host/c/', '/run/desktop/mnt/host', '/run/desktop/mnt', '/host_mnt', '/host_mnt/C', '/mnt/host', '/mnt/host/d', '/d', '/srv/a/', '/srv//a', '/srv/a,/etc', '/srv/../etc', '/srv/$HOME', '/srv/a\nb', '/srv/a ', 'srv', 'C:\\a']) expect(isSource(s), JSON.stringify(s)).toBe(false)
})
