import { describe, it, expect, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import yaml from 'js-yaml'
import { loadRuntime, listRuntimes, oldRuntime, readRuntime, parseCapabilities, DOCKER_CAPABILITIES } from '../../services/runtimeLoader'
import { STOP_GRACE } from '../../services/imageMigration'
import { volumeTarget } from '../../services/dataVolumes'
import { runtimeImages } from '../../services/networkMigration'

const DIR = path.join(process.cwd(), 'runtimes')
type Service = { privileged?: boolean; runtime?: string; labels?: Record<string, string> }
const servicesOf = (name: string) => loadRuntime(name, DIR).docker_compose.services as Record<string, Service>

/** A file of the sandbox, as the runtime files mount it */
const mount = (file: string, target: string, ro = true) => ({ type: 'volume', source: 'p9m_files', target, ...(ro ? { read_only: true } : {}), volume: { subpath: `\${sandbox_path}/${file}`, nocopy: true } })

function expectSshMounts(name: string) {
  const sb = (loadRuntime(name, DIR).docker_compose.services as Record<string, { image: string; volumes: unknown[] }>).sandbox
  // The guest's root is /vm/rootfs in a qemu sandbox container
  const root = name === 'qemu' ? '/vm/rootfs' : ''
  expect(sb.image).toMatch(new RegExp(`^ghcr\\.io/csakaszamok/foxglove:\\d+\\.\\d+\\.\\d+-${name}$`))
  expect(sb.volumes).toEqual(expect.arrayContaining([mount('authorized_keys', `${root}/etc/instance/authorized_keys`), mount('ssh-host-keys', `${root}/etc/ssh/host-keys`, false)]))
  expect(sb).toMatchObject({ cpus: '${cpus}', mem_limit: '${memory}', memswap_limit: '${memory}' })
}

// The inner Docker cleans itself when the sandbox stops (prune-on-stop): time to do it, and the setting
describe('the runtimes give the inner Docker time to clean itself when the sandbox stops', () => {
  const grace = { gvisor: '3m', kata: '3m', qemu: '4m', sysbox: '3m', 'sysbox-vm': '2m' }
  // The others stay on 0.16.0: a newer image makes every sandbox of its runtime anew at the upgrade
  const foxglove: Record<string, string> = { gvisor: '0.17.0', qemu: '0.17.0' }
  for (const [name, want] of Object.entries(grace)) {
    it(name, () => {
      const sb = loadRuntime(name, DIR).docker_compose.services as Record<string, { stop_grace_period?: string; environment?: Record<string, string>; image?: string }>
      expect(sb.sandbox.stop_grace_period).toBe(want)
      expect(sb.sandbox.environment?.SLEEP_PRUNE).toBe('${sleep_prune}')
      expect(sb.sandbox.image).toBe(`ghcr.io/csakaszamok/foxglove:${foxglove[name] ?? '0.16.0'}-${name}`)
      // The image migration gives an existing sandbox the same time: its table must not drift from the runtime files
      expect(STOP_GRACE[name]).toBe(want)
    })
  }
  it('the image migration has a grace period for every runtime there is, and for dind (removed): a leftover dind sandbox keeps its own', () => {
    expect(Object.keys(STOP_GRACE).sort()).toEqual([...listRuntimes(DIR).map(r => r.name), 'dind'].sort())
    expect(STOP_GRACE.dind).toBe('2m')
  })
})

// The entrypoint is a shell script at first: as the container's first process it would lose a stop signal sent then
it('sysbox starts under an init, so that a stop in its first second is heard', () => {
  expect((servicesOf('sysbox') as Record<string, { init?: boolean }>).sandbox.init).toBe(true)
})

// On traefik-net a sandbox reached every other sandbox's ports: it is on its own network, frps there under its name
describe('the runtimes keep a sandbox off the network the sandboxes share', () => {
  for (const name of ['gvisor', 'kata', 'qemu', 'sysbox', 'sysbox-vm']) {
    it(name, () => {
      const s = loadRuntime(name, DIR).docker_compose.services as Record<string, { networks?: unknown; environment?: Record<string, string>; command?: string }>
      expect(s.sandbox.networks).toEqual(['default'])
      // Kata's DNS forwarder: on the sandbox's own network only, at its fixed address
      if (name === 'kata' || name === 'gvisor') expect(s.dns.networks).toEqual({ default: { ipv4_address: '${dns_ip}' } })
      expect(s.sandbox.environment?.FRP_SERVER_PORT).toBe('65000')
      expect(s.frps.networks).toEqual({ default: null, 'traefik-net': { aliases: ['${name}'] } })
      expect(s.socat.networks).toEqual({ default: { aliases: ['registry-cache', '${registry_host}', '${ui_host}', '${user_host}'] }, 'traefik-net': null })
      expect(s.socat.command).toContain('8080:${name}-frps:65080 7500:${name}-frps:65075')
      // Purgatorium's Docker Hub and ghcr.io caches, for the sandbox's dockerd
      expect(s.socat.command).toContain('5000:p9m-registry-cache:5000 5001:p9m-registry-cache-ghcr:5000')
    })
  }
})

// VM (no Docker): Debian with systemd under Sysbox, its whole disk kept, apps from declared ports
describe('the sysbox-vm runtime', () => {
  const r = () => loadRuntime('sysbox-vm', DIR)
  const sb = () => (r().docker_compose.services as Record<string, { runtime?: string; volumes: string[]; stop_signal?: string; tmpfs?: string[]; labels: Record<string, string> }>).sandbox
  it('runs no Docker, its apps are declared, shown as VM (no Docker)', () => {
    expect(r().capabilities).toEqual({ docker: false, apps: 'declared' })
    expect(r().description).toMatch(/^VM \(no Docker\)/)
    expect(r().daemon_json).toBeUndefined()
    expect(sb().runtime).toBe('sysbox-runc')
    expectSshMounts('sysbox-vm')
  })
  it('keeps the whole disk (its system folders overlays over the base, nocopy), mounts the declared ports, and has no Docker mounts', () => {
    const dirs = ['etc', 'usr', 'var', 'opt']
    expect(sb().volumes).toEqual(expect.arrayContaining([...dirs.map(d => ({ type: 'volume', source: `system_${d}`, target: `/${d}`, volume: { nocopy: true } })),
      'sandbox_root:/root', 'sandbox_home:/home', 'sandbox_srv:/srv', mount('ports', '/etc/p9m/ports')]))
    expect(JSON.stringify(sb().volumes)).not.toMatch(/docker_data|certs|\/inner|daemon\.json/)
    const volumes = r().docker_compose.volumes as Record<string, { driver_opts?: Record<string, string> } | null>
    expect(Object.keys(volumes).sort()).toEqual(['p9m_files', 'sandbox_home', 'sandbox_root', 'sandbox_srv', 'system_etc', 'system_opt', 'system_usr', 'system_var'])
    for (const d of dirs) {
      expect(volumes[`system_${d}`]!.driver_opts).toEqual({ type: 'overlay', device: 'overlay', o: `lowerdir=\${system_base}/${d},upperdir=\${system_dir}/${d}/upper,workdir=\${system_dir}/${d}/work` })
    }
  })
  it('stops systemd with its own signal, on tmpfs /run', () => {
    expect(sb().stop_signal).toBe('SIGRTMIN+3')
    // Docker's tmpfs default is noexec and 1777: /tmp must run what is unpacked there (go test, installers, JNI
    // libraries), and /run is systemd's 0755
    expect(sb().tmpfs).toEqual(['/run:mode=755,exec', '/run/lock', '/tmp:mode=1777,exec'])
    expect(sb().labels['p9m.ssh']).toBe('true')
  })
})

describe('a runtime of one\'s own written for a release before 0.26', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-old-runtime-'))
  const put = (name: string, volume: string) => fs.writeFileSync(path.join(dir, `${name}.yaml`), `egress: { network: macvlan }\n# \${sandbox_dir} in a comment is nothing\ndocker_compose:\n  services:\n    sandbox:\n      image: example.test/foxglove:0.15.0-sysbox\n      volumes: ["${volume}"]\n`)
  put('mine', '${sandbox_dir}/inner:/inner:ro'); put('older', '${host_users_dir}/${name}/inner:/inner:ro'); put('right', 'docker_data:/var/lib/docker')

  it('is refused by its name, with what to do', () => {
    expect(() => loadRuntime('mine', dir)).toThrow(/runtime mine .*\$\{sandbox_dir\}.*docs\/upgrading\.md/)
    expect(() => loadRuntime('older', dir)).toThrow(/runtime older .*\$\{host_users_dir\}/)
    expect(oldRuntime('mine', dir)).toMatch(/runtimes\/mine\.yaml/)
    expect(oldRuntime('right', dir)).toBeUndefined()
    expect(oldRuntime('none', dir)).toBeUndefined()
  })
  it('stops no other one, and is logged once, not at every list', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubEnv('RUNTIMES_DIR', dir)
    try {
      // The migrations read it between, as it is: that is no reason to say it again
      for (let i = 0; i < 3; i++) { expect(listRuntimes(dir).map(r => r.name)).toEqual(['right']); expect(runtimeImages()).toHaveProperty('mine') }
      expect(err.mock.calls.map(c => String(c[0]).slice(0, 30))).toEqual(['[catalog] runtime mine skipped', '[catalog] runtime older skippe'])
    } finally { err.mockRestore(); vi.unstubAllEnvs() }
  })
  it('is still read for the sandboxes made from it: they stay on its image, and are no unknown runtime', () => {
    expect(readRuntime('mine', dir).egress).toEqual({ network: 'macvlan' })
    vi.stubEnv('RUNTIMES_DIR', dir)
    try {
      expect(runtimeImages()).toMatchObject({ mine: 'example.test/foxglove:0.15.0-sysbox', older: 'example.test/foxglove:0.15.0-sysbox' })
    } finally { vi.unstubAllEnvs() }
  })
})

describe('loadRuntime', () => {
  it('dind (privileged) is gone: an unknown runtime, and no runtime is privileged', () => {
    expect(() => loadRuntime('dind', DIR)).toThrow('Runtime not found: dind')
    const list = listRuntimes(DIR)
    expect(list.map(r => r.name)).not.toContain('dind')
    for (const r of list) expect(servicesOf(r.name).sandbox.privileged, r.name).toBeUndefined()
  })

  it('loads sysbox: sysbox-runc instead of privileged, with frps and socat, labelled with runtime and template, TLS through daemon_json', () => {
    const r = loadRuntime('sysbox', DIR)
    expect(r.name).toBe('sysbox')
    const s = servicesOf('sysbox')
    expect(Object.keys(s)).toEqual(['sandbox', 'frps', 'socat'])
    expect(s.sandbox.labels?.['p9m.template']).toBe('${template_name}')
    expect(s.sandbox.runtime).toBe('sysbox-runc')
    expect(s.sandbox.privileged).toBeUndefined()
    expect(s.sandbox.labels?.['p9m.runtime']).toBe('${runtime_name}')
    expect(s.sandbox.labels?.['p9m.compose']).toBe('${compose_source}')
    expect(s.sandbox.labels?.['p9m.ssh']).toBe('true')
    expect(r.daemon_json?.tlsverify).toBe(true)
    expectSshMounts('sysbox')
  })

  it('loads kata: the kata runtime instead of privileged, a DNS forwarder on its own subnet, no daemon_json', () => {
    const r = loadRuntime('kata', DIR)
    expect(r.description).toMatch(/Kata/)
    const s = servicesOf('kata') as Record<string, Service & { cap_add?: string[]; environment?: Record<string, string>; depends_on?: string[]; image?: string; volumes?: string[] }>
    expect(Object.keys(s)).toEqual(['sandbox', 'dns', 'frps', 'socat'])
    expect(s.sandbox.runtime).toBe('kata')
    expect(s.sandbox.privileged).toBeUndefined()
    expect(s.sandbox.cap_add).toEqual(['ALL'])
    expect(s.sandbox.environment?.DNS_SERVER).toBe('${dns_ip}')
    expect(s.sandbox.depends_on).toEqual(['dns'])
    expect(s.sandbox.labels?.['p9m.runtime']).toBe('${runtime_name}')
    expect(s.sandbox.labels?.['p9m.ssh']).toBe('true')
    expect(s.dns.image).toBe('coredns/coredns:1.11.3')
    expect(s.dns.volumes).toEqual([mount('Corefile', '/etc/coredns/Corefile')])
    expect(s.dns.labels).toEqual({ 'sablier.enable': 'true', 'sablier.group': '${name}' })
    expect((r.docker_compose as { networks: Record<string, unknown> }).networks).toEqual({
      default: { ipam: { config: [{ subnet: '${subnet}', ip_range: '${ip_range}' }] } },
      'traefik-net': { external: true },
    })
    expect(r.daemon_json).toBeUndefined()
    expectSshMounts('kata')
  })

  it('loads qemu: an unprivileged container with /dev/kvm, no own subnet or DNS forwarder, the guest root under /vm/rootfs', () => {
    const r = loadRuntime('qemu', DIR)
    expect(r.description).toMatch(/QEMU/)
    const s = servicesOf('qemu') as Record<string, Service & { devices?: string[]; sysctls?: unknown; cap_add?: unknown; security_opt?: unknown; device_cgroup_rules?: unknown; environment?: Record<string, string>; stop_grace_period?: string; volumes?: string[]; depends_on?: unknown }>
    expect(Object.keys(s)).toEqual(['sandbox', 'frps', 'socat'])
    for (const key of ['privileged', 'runtime', 'cap_add', 'security_opt', 'device_cgroup_rules', 'depends_on'] as const) expect(s.sandbox[key], key).toBeUndefined()
    expect(s.sandbox.devices).toEqual(['/dev/kvm'])
    expect(s.sandbox.sysctls).toEqual({ 'net.ipv6.conf.all.disable_ipv6': '1' })
    expect(s.sandbox.stop_grace_period).toBe('4m')
    expect(s.sandbox.environment?.DNS_SERVER).toBeUndefined()
    expect(s.sandbox.environment?.VM_DOCKER_DISK_MB).toBe('${disk_mb}')
    expect(s.sandbox.labels).toMatchObject({ 'p9m.exec': 'p9m-vm-exec', 'p9m.guest-root': '/vm/rootfs', 'p9m.runtime': '${runtime_name}', 'p9m.ssh': 'true' })
    for (const v of s.sandbox.volumes ?? []) expect(volumeTarget(v), JSON.stringify(v)).toMatch(/^\/vm\/rootfs\//)
    expect(JSON.stringify(r.docker_compose)).not.toContain('${subnet}')
    expect((r.docker_compose as { networks: Record<string, unknown> }).networks).toEqual({ 'traefik-net': { external: true } })
    expect(r.daemon_json).toBeUndefined()
    expectSshMounts('qemu')
  })

  it('refuses unknown names and anything that is not a plain name', () => {
    for (const n of ['nope', 'dind', '../templates/starter/compose', 'sysbox/../sysbox', '..\\sysbox', '', 'Sysbox']) {
      expect(() => loadRuntime(n, DIR), n).toThrow(`Runtime not found: ${n}`)
    }
  })
})

describe('listRuntimes', () => {
  it('lists gvisor, kata, qemu, sysbox and sysbox-vm, sorted, each with a description', () => {
    const list = listRuntimes(DIR)
    expect(list.map(r => r.name)).toEqual(['gvisor', 'kata', 'qemu', 'sysbox', 'sysbox-vm'])
    for (const r of list) expect(r.description).toBeTruthy()
  })

  it('returns [] for a missing directory', () => {
    expect(listRuntimes(path.join(DIR, 'missing'))).toEqual([])
  })

  it('skips a runtime whose YAML does not parse', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-runtimes-'))
    try {
      fs.writeFileSync(path.join(dir, 'good.yaml'), 'description: ok\ndocker_compose: {}\n')
      fs.writeFileSync(path.join(dir, 'bad.yaml'), 'docker_compose: [\n')
      expect(listRuntimes(dir).map(r => r.name)).toEqual(['good'])
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('the sandbox router reaches socat by name', () => {
  // Not by the container's address: after a wake Traefik learns that only ~1.5 s after Sablier lets the
  // request through, and meanwhile sent it to the stopped container's empty address (500 Internal Server Error)
  it.each(['gvisor', 'kata', 'qemu', 'sysbox', 'sysbox-vm'])('%s', name => {
    const labels = servicesOf(name).socat.labels ?? {}
    expect(labels['traefik.http.services.frps-${name}.loadbalancer.server.url']).toBe('http://${name}-socat:8080')
    expect(labels['traefik.http.services.frps-${name}.loadbalancer.server.port']).toBeUndefined()
  })
})

describe('the sandbox router exists only while the sandbox runs', () => {
  // Asleep, its requests fall to p9m's catch-all, which wakes it within the owner's limits
  it.each(['gvisor', 'kata', 'qemu', 'sysbox', 'sysbox-vm'])('%s', name => {
    expect(servicesOf(name).socat.labels?.['traefik.docker.allownonrunning']).toBeUndefined()
  })
})

describe('the sandbox keeps /opt, /root, /home and /srv in named volumes', () => {
  // Without them, a deep sleep (compose down) or a removed container lost what was written there
  it.each(['gvisor', 'kata', 'qemu', 'sysbox'])('%s', name => {
    const r = loadRuntime(name, DIR)
    const sb = (r.docker_compose.services as Record<string, { volumes: string[] }>).sandbox
    const root = name === 'qemu' ? '/vm/rootfs' : ''
    expect(sb.volumes).toEqual(expect.arrayContaining([`sandbox_opt:${root}/opt`, `sandbox_root:${root}/root`, `sandbox_home:${root}/home`, `sandbox_srv:${root}/srv`]))
    expect(Object.keys((r.docker_compose as { volumes: Record<string, unknown> }).volumes)).toEqual(expect.arrayContaining(['docker_data', 'sandbox_opt', 'sandbox_root', 'sandbox_home', 'sandbox_srv']))
  })
})

describe('capabilities', () => {
  for (const name of ['sysbox', 'gvisor', 'kata', 'qemu']) {
    it(`${name} is a Docker runtime`, () => {
      expect(loadRuntime(name, DIR).capabilities).toEqual({ docker: true, apps: 'labels' })
    })
    // A stamp (p9m.docker, p9m.apps) goes into this map at create
    it(`${name} writes its sandbox labels as a map`, () => {
      const labels = servicesOf(name).sandbox.labels
      expect(labels && typeof labels === 'object' && !Array.isArray(labels)).toBe(true)
    })
  }

  it('no block: Docker and labels', () => {
    expect(parseCapabilities(undefined, 'x')).toEqual(DOCKER_CAPABILITIES)
    expect(DOCKER_CAPABILITIES).toEqual({ docker: true, apps: 'labels' })
  })
  it('docker: false with apps: declared', () => {
    expect(parseCapabilities({ docker: false, apps: 'declared' }, 'x')).toEqual({ docker: false, apps: 'declared' })
  })
  it('docker: false needs apps: declared', () => {
    expect(() => parseCapabilities({ docker: false }, 'x')).toThrow(/x: docker: false needs apps: declared/)
  })
  it('apps is labels or declared', () => {
    expect(() => parseCapabilities({ apps: 'containers' }, 'x')).toThrow(/x: apps must be labels or declared/)
  })

  it('a runtime file with the block is read; one with a bad block is left out of the list', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-caps-'))
    fs.writeFileSync(path.join(tmp, 'vm.yaml'), 'description: vm\ncapabilities: { docker: false, apps: declared }\ndocker_compose: {}\n')
    fs.writeFileSync(path.join(tmp, 'bad.yaml'), 'description: bad\ncapabilities: { docker: false }\ndocker_compose: {}\n')
    expect(loadRuntime('vm', tmp).capabilities.docker).toBe(false)
    expect(listRuntimes(tmp).map(r => r.name)).toEqual(['vm'])
  })
})

describe('egress: the network a runtime puts its sandboxes on behind the gateway', () => {
  it('the shipped runtimes: an internal macvlan network, qemu a bridge without the host address', () => {
    expect(Object.fromEntries(listRuntimes(DIR).map(r => [r.name, r.egress && { network: r.egress.network }]))).toEqual({
      gvisor: { network: 'macvlan' }, kata: { network: 'macvlan' }, qemu: { network: 'bridge' }, sysbox: { network: 'macvlan' }, 'sysbox-vm': { network: 'macvlan' },
    })
  })
  it("not in the sandbox's compose file", () => {
    for (const r of listRuntimes(DIR)) expect(r.docker_compose.egress, r.name).toBeUndefined()
  })
  it('a runtime without the block gets no gateway; a bad block leaves the runtime out', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-egress-'))
    fs.writeFileSync(path.join(tmp, 'plain.yaml'), 'description: plain\ndocker_compose: {}\n')
    fs.writeFileSync(path.join(tmp, 'bad.yaml'), 'description: bad\negress: { network: host }\ndocker_compose: {}\n')
    fs.writeFileSync(path.join(tmp, 'list.yaml'), 'description: list\negress: [macvlan]\ndocker_compose: {}\n')
    fs.writeFileSync(path.join(tmp, 'text.yaml'), 'description: text\negress: { network: macvlan, daemon_json: "mtu: 9000" }\ndocker_compose: {}\n')
    expect(loadRuntime('plain', tmp).egress).toBeUndefined()
    expect(() => loadRuntime('bad', tmp)).toThrow(/bad: egress network must be macvlan or bridge/)
    expect(() => loadRuntime('list', tmp)).toThrow(/list: egress must be a map/)
    expect(() => loadRuntime('text', tmp)).toThrow(/text: egress daemon_json must be a map/)
    expect(listRuntimes(tmp).map(r => r.name)).toEqual(['plain'])
  })
})

// A change to one of them that forgets the other fails here
describe('the gvisor runtime is the kata one, but for what gVisor needs', () => {
  type File = { description?: string; egress?: unknown; daemon_json?: unknown; docker_compose: { services: { sandbox: Record<string, unknown> & { environment: Record<string, string> } } } }
  const read = (name: string) => yaml.load(fs.readFileSync(path.join(DIR, `${name}.yaml`), 'utf8')) as File

  it('its own settings', () => {
    const { description, egress, daemon_json, docker_compose } = read('gvisor')
    expect(description).toBe('gVisor: each sandbox on a kernel of its own in user space; needs no KVM, slower databases')
    // docker0 has a setting of its own; every other network is made with the default options
    expect(egress).toEqual({ network: 'macvlan', daemon_json: { mtu: 65000, 'default-network-opts': { bridge: { 'com.docker.network.driver.mtu': '65000' } } } })
    expect(daemon_json).toEqual({ features: { 'containerd-snapshotter': false }, ip6tables: false })
    const sb = docker_compose.services.sandbox
    expect(sb).toMatchObject({ image: 'ghcr.io/csakaszamok/foxglove:0.17.0-gvisor', runtime: 'gvisor', pids_limit: 16384 })
    expect(sb.environment.DOCKER_IPTABLES_LEGACY).toBe('1')
    expect(sb).not.toHaveProperty('device_cgroup_rules')
  })

  it('everything else as kata', () => {
    const rest = (name: string) => {
      const file = read(name)
      delete file.description
      delete file.egress
      delete file.daemon_json
      const sb = file.docker_compose.services.sandbox
      for (const key of ['image', 'runtime', 'pids_limit', 'device_cgroup_rules']) delete sb[key]
      delete sb.environment.DOCKER_IPTABLES_LEGACY
      return file
    }
    expect(rest('gvisor')).toEqual(rest('kata'))
  })
})
