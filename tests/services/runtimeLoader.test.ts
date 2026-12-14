import { describe, it, expect } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { loadRuntime, listRuntimes, parseCapabilities, DOCKER_CAPABILITIES } from '../../services/runtimeLoader'
import { STOP_GRACE } from '../../services/imageMigration'

const DIR = path.join(process.cwd(), 'runtimes')
type Service = { privileged?: boolean; runtime?: string; labels?: Record<string, string> }
const servicesOf = (name: string) => loadRuntime(name, DIR).docker_compose.services as Record<string, Service>

function expectSshMounts(name: string) {
  const sb = (loadRuntime(name, DIR).docker_compose.services as Record<string, { image: string; volumes: string[] }>).sandbox
  // The guest's root is /vm/rootfs in a qemu sandbox container
  const root = name === 'qemu' ? '/vm/rootfs' : ''
  expect(sb.image).toMatch(new RegExp(`^ghcr\\.io/csakaszamok/foxglove:\\d+\\.\\d+\\.\\d+-${name}$`))
  expect(sb.volumes).toEqual(expect.arrayContaining([`\${sandbox_dir}/authorized_keys:${root}/etc/instance/authorized_keys:ro`, `\${sandbox_dir}/ssh-host-keys:${root}/etc/ssh/host-keys`]))
  expect(sb).toMatchObject({ cpus: '${cpus}', mem_limit: '${memory}', memswap_limit: '${memory}' })
}

// The inner Docker cleans itself when the sandbox stops (prune-on-stop): time to do it, and the setting
describe('the runtimes give the inner Docker time to clean itself when the sandbox stops', () => {
  const grace = { dind: '2m', kata: '2m', qemu: '3m', sysbox: '2m', 'sysbox-vm': '2m' }
  // sysbox-vm is the only runtime on foxglove 0.14.0: moving the others would migrate every sandbox's image
  const foxglove: Record<string, string> = { dind: '0.13.3', kata: '0.13.3', qemu: '0.13.3', sysbox: '0.13.3', 'sysbox-vm': '0.14.0' }
  for (const [name, want] of Object.entries(grace)) {
    it(name, () => {
      const sb = loadRuntime(name, DIR).docker_compose.services as Record<string, { stop_grace_period?: string; environment?: Record<string, string>; image?: string }>
      expect(sb.sandbox.stop_grace_period).toBe(want)
      expect(sb.sandbox.environment?.SLEEP_PRUNE).toBe('${sleep_prune}')
      expect(sb.sandbox.image).toBe(`ghcr.io/csakaszamok/foxglove:${foxglove[name]}-${name}`)
      // The image migration gives an existing sandbox the same time: its table must not drift from the runtime files
      expect(STOP_GRACE[name]).toBe(want)
    })
  }
  it('the image migration has a grace period for exactly the runtimes there are', () => {
    expect(Object.keys(STOP_GRACE).sort()).toEqual(listRuntimes(DIR).map(r => r.name).sort())
  })
})

// On traefik-net a sandbox reached every other sandbox's ports: it is on its own network, frps there under its name
describe('the runtimes keep a sandbox off the network the sandboxes share', () => {
  for (const name of ['dind', 'kata', 'qemu', 'sysbox', 'sysbox-vm']) {
    it(name, () => {
      const s = loadRuntime(name, DIR).docker_compose.services as Record<string, { networks?: unknown; environment?: Record<string, string>; command?: string }>
      expect(s.sandbox.networks).toEqual(['default'])
      // Kata's DNS forwarder: on the sandbox's own network only, at its fixed address
      if (name === 'kata') expect(s.dns.networks).toEqual({ default: { ipv4_address: '${dns_ip}' } })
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
  const sb = () => (r().docker_compose.services as Record<string, { runtime?: string; volumes: string[]; stop_signal?: string; tmpfs?: string[]; read_only?: boolean; labels: Record<string, string> }>).sandbox
  it('runs no Docker, its apps are declared, shown as VM (no Docker)', () => {
    expect(r().capabilities).toEqual({ docker: false, apps: 'declared' })
    expect(r().description).toMatch(/^VM \(no Docker\)/)
    expect(r().daemon_json).toBeUndefined()
    expect(sb().runtime).toBe('sysbox-runc')
    expectSshMounts('sysbox-vm')
  })
  it('keeps the whole disk, mounts the declared ports, and has no Docker mounts', () => {
    expect(sb().volumes).toEqual(expect.arrayContaining(['sandbox_etc:/etc', 'sandbox_usr:/usr', 'sandbox_var:/var', 'sandbox_opt:/opt', 'sandbox_root:/root', 'sandbox_home:/home', 'sandbox_srv:/srv', '${sandbox_dir}/ports:/etc/p9m/ports:ro']))
    expect(sb().volumes.join(' ')).not.toMatch(/docker_data|certs|\/inner|daemon\.json/)
    expect(Object.keys(r().docker_compose.volumes as object).sort()).toEqual(['sandbox_etc', 'sandbox_home', 'sandbox_opt', 'sandbox_root', 'sandbox_srv', 'sandbox_usr', 'sandbox_var'])
  })
  // Only the kept folders can be written: a /data made at the root would be lost, silently, when the container is made
  // anew (deep sleep, image upgrade) and is in no backup. Read-only, the write fails at once
  it('has a read-only root: what it writes is in a kept folder or in memory', () => {
    expect(sb().read_only).toBe(true)
  })

  it('stops systemd with its own signal, on tmpfs /run', () => {
    expect(sb().stop_signal).toBe('SIGRTMIN+3')
    // Docker's tmpfs default is noexec and 1777: /tmp must run what is unpacked there (go test, installers, JNI
    // libraries), and /run is systemd's 0755
    expect(sb().tmpfs).toEqual(['/run:mode=755,exec', '/run/lock', '/tmp:mode=1777,exec'])
    expect(sb().labels['p9m.ssh']).toBe('true')
  })
})

describe('loadRuntime', () => {
  it('loads dind: privileged sandbox with frps and socat, labelled with runtime and template', () => {
    const r = loadRuntime('dind', DIR)
    expect(r.name).toBe('dind')
    expect(r.description).toMatch(/privileged/i)
    const s = servicesOf('dind')
    expect(Object.keys(s)).toEqual(['sandbox', 'frps', 'socat'])
    expect(s.sandbox.privileged).toBe(true)
    expect(s.sandbox.labels?.['p9m.runtime']).toBe('${runtime_name}')
    expect(s.sandbox.labels?.['p9m.template']).toBe('${template_name}')
    expect(s.sandbox.labels?.['p9m.compose']).toBe('${compose_source}')
    expect(s.sandbox.labels?.['p9m.ssh']).toBe('true')
    expect(r.daemon_json).toBeUndefined()
    expectSshMounts('dind')
  })

  it('loads sysbox: sysbox-runc instead of privileged, TLS through daemon_json', () => {
    const r = loadRuntime('sysbox', DIR)
    const s = servicesOf('sysbox')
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
    expect(s.dns.volumes).toEqual(['${sandbox_dir}/Corefile:/etc/coredns/Corefile:ro'])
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
    const s = servicesOf('qemu') as Record<string, Service & { devices?: string[]; cap_add?: unknown; security_opt?: unknown; device_cgroup_rules?: unknown; environment?: Record<string, string>; stop_grace_period?: string; volumes?: string[]; depends_on?: unknown }>
    expect(Object.keys(s)).toEqual(['sandbox', 'frps', 'socat'])
    for (const key of ['privileged', 'runtime', 'cap_add', 'security_opt', 'device_cgroup_rules', 'depends_on'] as const) expect(s.sandbox[key], key).toBeUndefined()
    expect(s.sandbox.devices).toEqual(['/dev/kvm'])
    expect(s.sandbox.stop_grace_period).toBe('3m')
    expect(s.sandbox.environment?.DNS_SERVER).toBeUndefined()
    expect(s.sandbox.environment?.VM_DOCKER_DISK_MB).toBe('${disk_mb}')
    expect(s.sandbox.labels).toMatchObject({ 'p9m.exec': 'p9m-vm-exec', 'p9m.guest-root': '/vm/rootfs', 'p9m.runtime': '${runtime_name}', 'p9m.ssh': 'true' })
    for (const v of s.sandbox.volumes ?? []) expect(v.split(':')[1], v).toMatch(/^\/vm\/rootfs\//)
    expect(JSON.stringify(r.docker_compose)).not.toContain('${subnet}')
    expect((r.docker_compose as { networks: Record<string, unknown> }).networks).toEqual({ 'traefik-net': { external: true } })
    expect(r.daemon_json).toBeUndefined()
    expectSshMounts('qemu')
  })

  it('refuses unknown names and anything that is not a plain name', () => {
    for (const n of ['nope', '../templates/starter/compose', 'dind/../dind', '..\\dind', '', 'Dind']) {
      expect(() => loadRuntime(n, DIR), n).toThrow(`Runtime not found: ${n}`)
    }
  })
})

describe('listRuntimes', () => {
  it('lists dind, kata, qemu, sysbox and sysbox-vm, sorted, each with a description', () => {
    const list = listRuntimes(DIR)
    expect(list.map(r => r.name)).toEqual(['dind', 'kata', 'qemu', 'sysbox', 'sysbox-vm'])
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
  it.each(['dind', 'kata', 'qemu', 'sysbox', 'sysbox-vm'])('%s', name => {
    const labels = servicesOf(name).socat.labels ?? {}
    expect(labels['traefik.http.services.frps-${name}.loadbalancer.server.url']).toBe('http://${name}-socat:8080')
    expect(labels['traefik.http.services.frps-${name}.loadbalancer.server.port']).toBeUndefined()
  })
})

describe('the sandbox router exists only while the sandbox runs', () => {
  // Asleep, its requests fall to p9m's catch-all, which wakes it within the owner's limits
  it.each(['dind', 'kata', 'qemu', 'sysbox', 'sysbox-vm'])('%s', name => {
    expect(servicesOf(name).socat.labels?.['traefik.docker.allownonrunning']).toBeUndefined()
  })
})

describe('the sandbox keeps /opt, /root, /home and /srv in named volumes', () => {
  // Without them, a deep sleep (compose down) or a removed container lost what was written there
  it.each(['dind', 'kata', 'qemu', 'sysbox'])('%s', name => {
    const r = loadRuntime(name, DIR)
    const sb = (r.docker_compose.services as Record<string, { volumes: string[] }>).sandbox
    const root = name === 'qemu' ? '/vm/rootfs' : ''
    expect(sb.volumes).toEqual(expect.arrayContaining([`sandbox_opt:${root}/opt`, `sandbox_root:${root}/root`, `sandbox_home:${root}/home`, `sandbox_srv:${root}/srv`]))
    expect(Object.keys((r.docker_compose as { volumes: Record<string, unknown> }).volumes)).toEqual(expect.arrayContaining(['docker_data', 'sandbox_opt', 'sandbox_root', 'sandbox_home', 'sandbox_srv']))
  })
})

describe('capabilities', () => {
  for (const name of ['sysbox', 'kata', 'qemu', 'dind']) {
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
