import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import yaml from 'js-yaml'
import { SYS_ADMIN_PROFILE } from '../../services/helperCommands'
// @ts-expect-error a plain .mjs script
import { profileFrom, MOBY_COMMIT } from '../../scripts/seccomp-profile.mjs'

// The seccomp profile of the helpers with CAP_SYS_ADMIN. That the kernel does what it says: tests/seccomp.sh (e2e)
type Rule = { names: string[]; action: string; args?: unknown[]; errnoRet?: number; includes?: { caps?: string[]; arches?: string[] }; excludes?: { caps?: string[]; arches?: string[] } }
type Profile = { defaultAction: string; defaultErrnoRet: number; syscalls: Rule[] }
const root = path.join(__dirname, '..', '..')
const json = (file: string) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')) as Profile
const FILE = 'seccomp/sys-admin-helpers.json'
const profile = json(FILE)
const dockers = json('tests/fixtures/moby-seccomp-default.json')

const allows = (p: Profile, name: string) => p.syscalls.filter(r => r.names.includes(name) && r.action === 'SCMP_ACT_ALLOW')

describe('the seccomp profile of the helpers with CAP_SYS_ADMIN', () => {
  it("is Docker's default of the pinned commit, as the script changes it", () => {
    expect(MOBY_COMMIT).toMatch(/^[0-9a-f]{40}$/)
    expect(JSON.stringify(profile)).toBe(JSON.stringify(profileFrom(dockers)))
  })

  it('refuses what it does not name', () => {
    expect(profile).toMatchObject({ defaultAction: 'SCMP_ACT_ERRNO', defaultErrnoRet: 1 })
    expect(new Set(profile.syscalls.map(r => r.action))).toEqual(new Set(['SCMP_ACT_ALLOW', 'SCMP_ACT_ERRNO']))
  })

  it.each(['mount', 'umount', 'umount2', 'pivot_root', 'unshare', 'setns', 'fsopen', 'fsconfig', 'fsmount', 'fspick', 'move_mount', 'open_tree', 'mount_setattr', 'keyctl'])('no rule allows %s', name => {
    expect(allows(profile, name)).toEqual([])
  })

  it("Docker's own allows them with the capability: the list above is not of names it does not know", () => {
    for (const name of ['mount', 'umount2', 'unshare', 'setns', 'fsopen', 'move_mount', 'open_tree', 'mount_setattr']) {
      expect(allows(dockers, name).map(r => r.includes?.caps), name).toEqual([['CAP_SYS_ADMIN']])
    }
  })

  it.each([['open_by_handle_at', 'CAP_DAC_READ_SEARCH'], ['bpf', 'CAP_BPF'], ['perf_event_open', 'CAP_PERFMON']])('%s only with %s, which docker-filter gives no helper', (name, cap) => {
    expect(allows(profile, name).map(r => r.includes?.caps)).toEqual([[cap]])
  })

  it('no rule asks about CAP_SYS_ADMIN: having it changes nothing', () => {
    expect(JSON.stringify(profile)).not.toContain('CAP_SYS_ADMIN')
  })

  it('clone makes no namespace, and clone3 is "not there", so that libc takes clone', () => {
    // CLONE_NEWNS, NEWCGROUP, NEWUTS, NEWIPC, NEWUSER, NEWPID and NEWNET
    const mask = 0x7e020000
    expect(allows(profile, 'clone')).toHaveLength(2)
    for (const r of allows(profile, 'clone')) expect(r.args).toEqual([{ index: r.includes?.arches ? 1 : 0, value: mask, op: 'SCMP_CMP_MASKED_EQ' }])
    expect(profile.syscalls.filter(r => r.names.includes('clone3'))).toEqual([{ names: ['clone3'], action: 'SCMP_ACT_ERRNO', errnoRet: 38, excludes: {} }])
  })

  describe('ioctl', () => {
    const rules = profile.syscalls.filter(r => r.names.includes('ioctl'))
    const [arg] = (rules[0].args ?? []) as { index: number; value: number; valueTwo: number; op: string }[]
    const passes = (request: number) => (BigInt(request) & BigInt(arg.value)) === BigInt(arg.valueTwo)

    it("one rule of its own, for the terminal's requests", () => {
      expect(rules).toEqual([{ names: ['ioctl'], action: 'SCMP_ACT_ALLOW', args: [{ index: 1, value: 0xff00, valueTwo: 0x5400, op: 'SCMP_CMP_MASKED_EQ' }] }])
      expect(allows(dockers, 'ioctl').map(r => r.args)).toEqual([undefined])
    })
    it.each([['TCGETS', 0x5401], ['TIOCGWINSZ', 0x5413], ['FIONREAD', 0x541b], ['FIONBIO', 0x5421], ['FIOCLEX', 0x5451], ['TCGETS2', 0x802c542a]])('%s passes', (_, request) => {
      expect(passes(request)).toBe(true)
    })
    it.each([
      ['XFS_IOC_OPEN_BY_HANDLE', 0xc038586b], ['XFS_IOC_FSBULKSTAT', 0xc0205865], ['XFS_IOC_GOINGDOWN', 0x8004587d], ['FIFREEZE', 0xc0045877], ['FITHAW', 0xc0045878],
      ['FICLONE', 0x40049409], ['FS_IOC_SETFLAGS', 0x40086602], ['LOOP_SET_FD', 0x4c00], ['FIGETBSZ', 2],
      // What the kernel drops of the argument does not make another request a terminal's
      ['XFS_IOC_OPEN_BY_HANDLE with high bits', 0x5400_c038586b],
    ])('%s does not', (_, request) => {
      expect(passes(request)).toBe(false)
    })
  })

  it.each(['getxattr', 'setxattr', 'lsetxattr', 'mknod', 'mknodat', 'chown', 'execve'])('%s is allowed to all: restic and tar need it', name => {
    expect(allows(profile, name).some(r => !r.args && !r.includes?.caps && !r.includes?.arches)).toBe(true)
  })
})

describe('where the profile is', () => {
  it("in the image, which is the executor's (its docker CLI reads it) and docker-filter's (compares with it)", () => {
    expect(SYS_ADMIN_PROFILE).toBe(`/app/${FILE}`)
    expect(fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8')).toMatch(/^COPY seccomp \.\/seccomp\r?$/m)
    const ignored = fs.readFileSync(path.join(root, '.dockerignore'), 'utf8').split(/\r?\n/)
    for (const line of ['seccomp', '*.json', '**/*.json', '*']) expect(ignored).not.toContain(line)
    const { services } = yaml.load(fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8')) as { services: Record<string, { image: string; volumes: string[] }> }
    expect(services['p9m-executor'].image).toBe(services['docker-filter'].image)
    // Nothing mounted over it
    for (const s of ['p9m-executor', 'docker-filter']) for (const v of services[s].volumes) expect(v).not.toMatch(/:\/app(\/seccomp.*)?(:|$)/)
  })

  it("in development both have the checkout's", () => {
    const { services } = yaml.load(fs.readFileSync(path.join(root, 'docker-compose.dev.yml'), 'utf8')) as { services: Record<string, { volumes: string[] }> }
    for (const s of ['p9m-executor', 'docker-filter']) expect(services[s].volumes, s).toContain('./seccomp:/app/seccomp:ro')
  })
})
