import { describe, it, expect, vi, beforeEach } from 'vitest'

let installed: string[] | Error = ['runc']
vi.mock('../../services/docker', () => ({ dockerRuntimes: vi.fn(async () => { if (installed instanceof Error) throw installed; return installed }) }))
let sysbox: number[] | null = [0, 7, 1]
vi.mock('../../services/sysboxVersion', async importActual => ({ ...await importActual<typeof import('../../services/sysboxVersion')>(), sysboxVersion: vi.fn(async () => sysbox) }))
let kata: number[] | null = [4, 3, 1]
vi.mock('../../services/kataVersion', async importActual => ({ ...await importActual<typeof import('../../services/kataVersion')>(), kataVersion: vi.fn(async () => kata) }))
let gvisor: number[] | null = [20261224, 0]
vi.mock('../../services/gvisorVersion', async importActual => ({ ...await importActual<typeof import('../../services/gvisorVersion')>(), gvisorVersion: vi.fn(async () => gvisor) }))
let desktop: boolean | Error = false
let kvm: string | null = null
vi.mock('../../services/qemuHost', () => ({ KVM_UNCHECKED: 'cannot check KVM right now', onDockerDesktopWindows: vi.fn(async () => desktop === true), onDockerDesktop: vi.fn(async () => { if (desktop instanceof Error) throw desktop; return desktop }), kvmProblem: vi.fn(async () => kvm) }))
vi.stubEnv('RUNTIMES_DIR', './runtimes')
const { defaultRuntime, runtimeMissing, qemuWrongHost, runtimeAllowed, allowedRuntimes, gvisorServiceOn, hostHasGvisor, _resetDefaultRuntime } = await import('../../services/defaultRuntime')

beforeEach(() => { _resetDefaultRuntime(); installed = ['runc']; kata = [4, 3, 1]; gvisor = [20261224, 0]; desktop = false; kvm = null })

/** What docker-compose.desktop.yml gives the executor */
const SERVICE = { P9M_GVISOR_SERVICE: 'on' }

describe('defaultRuntime', () => {
  it('auto (the default): sysbox, with or without sysbox-runc on the host (a create then says sysbox is missing)', async () => {
    expect(await defaultRuntime({ ALLOWED_RUNTIMES: 'all' })).toBe('sysbox')
    expect(await defaultRuntime({ ALLOWED_RUNTIMES: 'sysbox,dind' })).toBe('sysbox')
    expect(await defaultRuntime({})).toBe('sysbox')
    _resetDefaultRuntime(); installed = ['runc', 'sysbox-runc']
    expect(await defaultRuntime({ DEFAULT_RUNTIME: 'auto' })).toBe('sysbox')
  })
  it('auto: Docker Desktop for Windows with KVM and qemu allowed picks qemu, even with sysbox-runc', async () => {
    desktop = true
    expect(await defaultRuntime({})).toBe('qemu')
    installed = ['runc', 'sysbox-runc']
    expect(await defaultRuntime({})).toBe('qemu')
  })
  it('auto: Docker Desktop for Windows without KVM: sysbox (which a create says is missing)', async () => {
    desktop = true; kvm = 'no /dev/kvm'
    expect(await defaultRuntime({ ALLOWED_RUNTIMES: 'all' })).toBe('sysbox')
    expect(await defaultRuntime({})).toBe('sysbox')
  })
  it('auto: qemu not in ALLOWED_RUNTIMES is never picked; other hosts never pick it', async () => {
    desktop = true
    expect(await defaultRuntime({ ALLOWED_RUNTIMES: 'sysbox' })).toBe('sysbox')
    desktop = false
    expect(await defaultRuntime({ ALLOWED_RUNTIMES: 'sysbox,qemu' })).toBe('sysbox')
    expect(await defaultRuntime({ ALLOWED_RUNTIMES: 'all' })).toBe('sysbox')
  })
  it('a runtime named in DEFAULT_RUNTIME is kept as it is', async () => {
    expect(await defaultRuntime({ DEFAULT_RUNTIME: 'kata' })).toBe('kata')
  })
  it('DEFAULT_RUNTIME=dind (removed) counts as auto', async () => {
    expect(await defaultRuntime({ DEFAULT_RUNTIME: 'dind' })).toBe('sysbox')
    expect(await defaultRuntime({ DEFAULT_RUNTIME: ' Dind ' })).toBe('sysbox')
    desktop = true
    expect(await defaultRuntime({ DEFAULT_RUNTIME: 'dind' })).toBe('qemu')
    desktop = false
    expect(await defaultRuntime({ DEFAULT_RUNTIME: 'sysbox' })).toBe('sysbox')
  })
  it('auto: gvisor on Docker Desktop with its service, with or without KVM, also while it is not registered yet', async () => {
    desktop = true
    for (const k of [null, 'no /dev/kvm']) { kvm = k; expect(await defaultRuntime(SERVICE)).toBe('gvisor') }
  })
  it('auto: gvisor wherever Docker has it registered, also beside sysbox', async () => {
    installed = ['runc', 'sysbox-runc', 'gvisor']
    for (const env of [{}, { DEFAULT_RUNTIME: 'auto' }, { DEFAULT_RUNTIME: 'dind' }, { ALLOWED_RUNTIMES: 'all' }, { ALLOWED_RUNTIMES: 'sysbox,gvisor' }, SERVICE]) expect(await defaultRuntime(env), JSON.stringify(env)).toBe('gvisor')
    desktop = true
    expect(await defaultRuntime({})).toBe('gvisor')
  })
  it('auto: not where ALLOWED_RUNTIMES leaves it out; a DEFAULT_RUNTIME of the operator\'s own stays', async () => {
    installed = ['runc', 'sysbox-runc', 'gvisor']
    expect(await defaultRuntime({ ALLOWED_RUNTIMES: 'sysbox' })).toBe('sysbox')
    expect(await defaultRuntime({ DEFAULT_RUNTIME: 'sysbox' })).toBe('sysbox')
    desktop = true
    expect(await defaultRuntime({ ...SERVICE, ALLOWED_RUNTIMES: 'sysbox,qemu' })).toBe('qemu')
  })
  it('auto: a Docker that does not list its runtimes gets no guess, and is asked again', async () => {
    installed = new Error('Cannot connect to the Docker daemon')
    await expect(defaultRuntime({})).rejects.toMatchObject({ status: 503, rule: expect.stringMatching(/try again in a minute/) })
    installed = ['runc', 'gvisor']
    expect(await defaultRuntime({})).toBe('gvisor')
  })
  it('auto: a Docker that does not say what host it is gets no guess; without the service it is not asked', async () => {
    desktop = new Error('Docker did not say what host this is')
    await expect(defaultRuntime(SERVICE)).rejects.toBe(desktop)
    expect(await defaultRuntime({})).toBe('sysbox')
    expect(await defaultRuntime({ ...SERVICE, DEFAULT_RUNTIME: 'kata' })).toBe('kata')
  })
})

describe('gVisor on this host', () => {
  it("its service is in use where docker-compose.desktop.yml says on", () => {
    expect(gvisorServiceOn(SERVICE)).toBe(true)
    expect(gvisorServiceOn({})).toBe(false)
    expect(gvisorServiceOn({ P9M_GVISOR_SERVICE: '' })).toBe(false)
  })
  it('whether Docker lists it is asked each time', async () => {
    expect(await hostHasGvisor()).toBe(false)
    installed = ['runc', 'gvisor']
    expect(await hostHasGvisor()).toBe(true)
  })
})

describe('runtimeMissing', () => {
  it('sysbox too old for the sandbox image: says so; a version it cannot tell does not refuse', async () => {
    _resetDefaultRuntime(); installed = ['runc', 'sysbox-runc']
    sysbox = [0, 6, 7]
    expect(await runtimeMissing('sysbox')).toMatch(/sysbox 0\.6\.7 on this host is too old.*0\.7\.0/)
    sysbox = null
    expect(await runtimeMissing('sysbox')).toBeNull()
    sysbox = [0, 7, 1]
    expect(await runtimeMissing('sysbox')).toBeNull()
  })
  it('sysbox without sysbox-runc on the host says so, and what to do on a laptop; no word of the removed dind', async () => {
    expect(await runtimeMissing('sysbox', { DEFAULT_RUNTIME: 'sysbox' })).toMatch(/sysbox is not installed on this host/)
    expect(await runtimeMissing('sysbox', { DEFAULT_RUNTIME: 'sysbox' })).toMatch(/Linux VM/)
    expect(await runtimeMissing('sysbox', { DEFAULT_RUNTIME: 'sysbox' })).not.toMatch(/dind/)
    _resetDefaultRuntime(); installed = ['runc', 'sysbox-runc']
    expect(await runtimeMissing('sysbox', { DEFAULT_RUNTIME: 'sysbox' })).toBeNull()
  })
})

describe('runtimeMissing: a Linux server with neither gVisor nor sysbox, where auto falls to sysbox', () => {
  it('install-gvisor.sh is named first, sysbox as the option', async () => {
    for (const env of [{}, { DEFAULT_RUNTIME: 'dind' }, { ALLOWED_RUNTIMES: 'sysbox,gvisor' }]) {
      const why = await runtimeMissing('sysbox', env)
      expect(why, JSON.stringify(env)).toMatch(/^neither gVisor nor sysbox is installed on this host.*scripts\/install-gvisor\.sh.*or install sysbox/)
    }
  })
  it('not with a DEFAULT_RUNTIME of the operator\'s own, without gVisor allowed, beside gVisor, or on Docker Desktop', async () => {
    const only = /^sysbox is not installed on this host/
    expect(await runtimeMissing('sysbox', { DEFAULT_RUNTIME: 'sysbox' })).toMatch(only)
    expect(await runtimeMissing('sysbox', { ALLOWED_RUNTIMES: 'sysbox' })).toMatch(only)
    desktop = true
    expect(await runtimeMissing('sysbox', {})).toMatch(only)
    desktop = false; installed = ['runc', 'gvisor']; _resetDefaultRuntime()
    expect(await runtimeMissing('sysbox', {})).toMatch(only)
  })
})

describe('runtimeMissing: qemu', () => {
  it('Docker Desktop for Windows: null with KVM, the KVM message without', async () => {
    desktop = true
    expect(await runtimeMissing('qemu', {})).toBeNull()
    kvm = 'no /dev/kvm'
    expect(await runtimeMissing('qemu', {})).toBe('KVM is not available in Docker Desktop on this machine: the qemu runtime needs it (WSL 2 and nested virtualization; see Install). Without it, run Purgatorium in a Linux VM: https://csakaszamok.github.io/p9m/latest/windows-vm/')
  })
  it('a probe that could not run is not called a missing KVM', async () => {
    desktop = true; kvm = 'cannot check KVM right now: the probe took longer than 60 s'
    expect(await runtimeMissing('qemu', {})).toBe('cannot check KVM right now: the probe took longer than 60 s: the qemu runtime needs KVM, try again in a moment')
  })
  it('any other host: refused, unless ALLOWED_RUNTIMES names qemu (all does not count)', async () => {
    const refused = 'the qemu runtime is for Docker Desktop on Windows; on Linux use kata (scripts/install-kata.sh)'
    expect(await runtimeMissing('qemu', {})).toBe(refused)
    expect(await runtimeMissing('qemu', { ALLOWED_RUNTIMES: 'all' })).toBe(refused)
    expect(await runtimeMissing('qemu', { ALLOWED_RUNTIMES: 'sysbox,qemu' })).toBeNull()
    kvm = 'no /dev/kvm'
    expect(await runtimeMissing('qemu', { ALLOWED_RUNTIMES: 'qemu' })).toMatch(/^KVM is not available/)
  })
})

describe('runtimeMissing: qemu on a Linux host with KVM and the default list', () => {
  it('empty or unset ALLOWED_RUNTIMES (compose passes empty) is not naming qemu: refused, and qemuWrongHost', async () => {
    const refused = /^the qemu runtime is for Docker Desktop on Windows; on Linux use kata/
    expect(await runtimeMissing('qemu', { ALLOWED_RUNTIMES: '' })).toMatch(refused)
    expect(await runtimeMissing('qemu', {})).toMatch(refused)
    expect(await qemuWrongHost({ ALLOWED_RUNTIMES: '' })).toBe(true)
    expect(await qemuWrongHost({ ALLOWED_RUNTIMES: 'qemu' })).toBe(false)
  })
})

describe('runtimeMissing: gvisor', () => {
  it('gvisor missing: what to do on each host', async () => {
    expect(await runtimeMissing('gvisor')).toMatch(/run scripts\/install-gvisor\.sh/)
    expect(await runtimeMissing('gvisor', SERVICE)).toMatch(/run scripts\/install-gvisor\.sh/)
    desktop = true
    expect(await runtimeMissing('gvisor')).toMatch(/docker-compose\.desktop\.yml/)
    expect(await runtimeMissing('gvisor', SERVICE)).toMatch(/not registered with Docker yet.*try again in a moment/)
  })
  it('gvisor missing and Docker does not say what host it is: no guess', async () => {
    desktop = new Error('Docker did not say what host this is')
    await expect(runtimeMissing('gvisor', SERVICE)).rejects.toBe(desktop)
  })
  it('a list of runtimes without gvisor is asked for again after 10 s, one with it is kept', async () => {
    vi.useFakeTimers()
    try {
      await runtimeMissing('gvisor'); installed = ['runc', 'gvisor']
      expect(await runtimeMissing('gvisor')).not.toBeNull()
      vi.advanceTimersByTime(10_001)
      expect(await runtimeMissing('gvisor')).toBeNull()
      installed = ['runc']
      vi.advanceTimersByTime(10_001)
      expect(await runtimeMissing('gvisor')).toBeNull()
    } finally { vi.useRealTimers() }
  })
  it('a gVisor that is too old names both versions and how to upgrade; an unknown version does not refuse', async () => {
    installed = ['runc', 'gvisor']; gvisor = [20261201, 0]
    const old = /gVisor release-20261201\.0 on this host is too old.*release-20261224\.0 or newer/
    expect(await runtimeMissing('gvisor')).toMatch(old)
    expect(await runtimeMissing('gvisor')).toMatch(/scripts\/install-gvisor\.sh/)
    desktop = true
    expect(await runtimeMissing('gvisor')).toMatch(old)
    expect(await runtimeMissing('gvisor')).toMatch(/add docker-compose\.desktop\.yml to COMPOSE_FILE/)
    expect(await runtimeMissing('gvisor')).not.toMatch(/install-gvisor|docker compose pull/)
    expect(await runtimeMissing('gvisor', SERVICE)).toMatch(old)
    expect(await runtimeMissing('gvisor', SERVICE)).toMatch(/docker compose pull && docker compose up -d/)
    expect(await runtimeMissing('gvisor', SERVICE)).not.toMatch(/install-gvisor/)
    gvisor = null
    expect(await runtimeMissing('gvisor', SERVICE)).toBeNull()
    gvisor = [20261224, 0]
    expect(await runtimeMissing('gvisor')).toBeNull()
  })
})

describe('runtimeMissing: kata and others', () => {
  it('kata without a kata runtime in Docker says how to install it', async () => {
    expect(await runtimeMissing('kata')).toMatch(/Kata is not installed.*scripts\/install-kata\.sh/)
  })
  it('kata older than 4.3.1 is too old; an unknown version does not refuse', async () => {
    installed = ['runc', 'kata']
    kata = [4, 2, 0]
    expect(await runtimeMissing('kata')).toMatch(/too old.*4\.3\.1/)
    kata = null
    expect(await runtimeMissing('kata')).toBeNull()
    kata = [4, 3, 1]
    expect(await runtimeMissing('kata')).toBeNull()
  })
  it('an unknown runtime (the removed dind too) is not missing: a create refuses it as unknown', async () => {
    expect(await runtimeMissing('dind')).toBeNull()
    expect(await runtimeMissing('nope')).toBeNull()
  })
})

describe('ALLOWED_RUNTIMES', () => {
  it('empty or unset: sysbox, qemu, sysbox-vm and gvisor; all: every runtime', () => {
    expect(allowedRuntimes({})).toEqual(['sysbox', 'qemu', 'sysbox-vm', 'gvisor'])
    expect(allowedRuntimes({ ALLOWED_RUNTIMES: '' })).toEqual(['sysbox', 'qemu', 'sysbox-vm', 'gvisor'])
    expect(allowedRuntimes({ ALLOWED_RUNTIMES: ' , ' })).toEqual(['sysbox', 'qemu', 'sysbox-vm', 'gvisor'])
    expect(runtimeAllowed('kata', {})).toBe(false)
    expect(runtimeAllowed('sysbox', {})).toBe(true)
    expect(runtimeAllowed('sysbox-vm', {})).toBe(true)
    expect(allowedRuntimes({ ALLOWED_RUNTIMES: 'All' })).toBeNull()
    expect(runtimeAllowed('kata', { ALLOWED_RUNTIMES: 'all' })).toBe(true)
  })
  it('the removed dind in the list counts for nothing: alone it is the default list', () => {
    expect(allowedRuntimes({ ALLOWED_RUNTIMES: 'dind' })).toEqual(['sysbox', 'qemu', 'sysbox-vm', 'gvisor'])
    expect(allowedRuntimes({ ALLOWED_RUNTIMES: 'sysbox, DIND' })).toEqual(['sysbox'])
    expect(runtimeAllowed('dind', { ALLOWED_RUNTIMES: 'sysbox,dind' })).toBe(false)
    expect(runtimeAllowed('dind', { ALLOWED_RUNTIMES: 'all' })).toBe(false)
  })
  it('a comma list (spaces and case ignored) allows only those', () => {
    const env = { ALLOWED_RUNTIMES: ' Sysbox, kata ' }
    expect(allowedRuntimes(env)).toEqual(['sysbox', 'kata'])
    expect(runtimeAllowed('sysbox', env)).toBe(true)
    expect(runtimeAllowed('qemu', env)).toBe(false)
  })
})
