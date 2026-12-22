import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import yaml from 'js-yaml'

// The VM for Windows without KVM: what can be checked of its cloud-init file and its docs page without a VM
const root = path.join(__dirname, '..')
const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n')
const text = read('scripts/windows-vm/cloud-init.yaml')
const config = yaml.load(text) as { write_files: { path: string; content: string; permissions?: string }[]; runcmd: string[][] }
const file = (p: string) => config.write_files.find(f => f.path === p)!
const script = file('/usr/local/sbin/p9m-vm-setup').content
const pinned = (name: string) => new RegExp(`^${name}='?([^'\n]+)'?$`, 'm').exec(script)?.[1] ?? ''
const page = read('docs/windows-vm.md')
const release = read('.github/workflows/release.yml')

describe('the cloud-init file', () => {
  // users or ssh_authorized_keys would take the place of Multipass's own: it could not reach the VM
  it('is cloud-config with these keys only', () => {
    expect(text.startsWith('#cloud-config\n')).toBe(true)
    expect(Object.keys(config).sort()).toEqual(['runcmd', 'write_files'])
    for (const f of config.write_files) expect(Object.keys(f).filter(k => !['path', 'content', 'permissions'].includes(k))).toEqual([])
  })

  it('runs its script, whose failure is its own', () => {
    expect(file('/usr/local/sbin/p9m-vm-setup').permissions).toBe('0755')
    expect(config.runcmd).toHaveLength(1)
    expect(config.runcmd[0].join(' ')).toMatch(/^bash -c set -o pipefail; \/usr\/local\/sbin\/p9m-vm-setup /)
    expect(spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' })).toMatchObject({ status: 0, stderr: '' })
  })

  it('has the address pools of the install page, and nothing in the ranges Windows takes for the VM', () => {
    const daemon = JSON.parse(file('/etc/docker/daemon.json').content) as { bip: string; 'default-address-pools': unknown[] }
    const pools = JSON.parse(/> (\{ "default-address-pools": .*\})/.exec(read('docs/install.md'))![1]) as typeof daemon
    expect(daemon['default-address-pools']).toEqual(pools['default-address-pools'])
    expect(daemon.bip).toMatch(/^10\./)
  })

  it('pins what it installs: the sysbox our tests run on, a Docker of 26 or newer, checksums', () => {
    expect(pinned('SYSBOX_VERSION')).toBe(/^ {2}SYSBOX_VERSION: (\S+)$/m.exec(read('.github/workflows/sysbox.yml'))![1])
    expect(Number(/^5:(\d+)\./.exec(pinned('DOCKER_VERSION'))![1])).toBeGreaterThanOrEqual(26)
    for (const v of ['CONTAINERD_VERSION', 'COMPOSE_VERSION']) expect(pinned(v), v).toMatch(/^\d+\.\d+\.\d+-/)
    for (const v of ['DOCKER_KEY_SHA256', 'SYSBOX_SHA256']) expect(pinned(v), v).toMatch(/^[0-9a-f]{64}$/)
  })

  it('takes only files the release has, and holds no secret', () => {
    const files = /for f in ([^;]+); do download/.exec(script)![1].split(' ')
    for (const f of files) expect(release, f).toMatch(new RegExp(`cp .*\\b${f.replace('.', '\\.')}|> dist/${f.replace('.', '\\.')}`))
    expect(text).not.toMatch(/ADMIN_TOKEN|ADMIN_PASSWORD|SESSION_SECRET|chpasswd|passwd:|PRIVATE KEY/)
  })
})

describe('docs/windows-vm.md', () => {
  it('downloads the file the release attaches, and gives that one to the VM', () => {
    expect(release).toContain('cp scripts/windows-vm/cloud-init.yaml dist/windows-vm-cloud-init.yaml')
    expect(page).toMatch(/curl\.exe -fsSLO \S+\/windows-vm-cloud-init\.yaml\n/)
    expect(page).toContain('--cloud-init windows-vm-cloud-init.yaml')
    expect(text).toContain('--cloud-init windows-vm-cloud-init.yaml')
  })

  it('names the paths the cloud-init file makes', () => {
    const dir = pinned('P9M_DIR')
    const used = [...page.matchAll(/ -d (\S+) /g)].map(m => m[1])
    expect(new Set(used)).toEqual(new Set([dir]))
    for (const m of page.matchAll(/-- bash (\S+\.sh)/g)) expect(script).toContain(m[1])
    expect(page).toContain('sudo /usr/local/sbin/p9m-vm-setup')
    const log = /tee -a (\S+)/.exec(config.runcmd[0][2])![1]
    expect(page).toContain(`cat ${log}`)
    expect(page).toContain(/echo "(p9m VM setup: done)"/.exec(script)![1])
    // The setting its sed changes is a line of the file setup.sh starts from
    expect(read('.env.example')).toMatch(/^ADMIN_LOGIN=/m)
  })
})
