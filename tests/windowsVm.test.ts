import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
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
// What makes the release's files (release.yml uses it)
const release = read('.github/actions/release-files/action.yml')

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

  it('checks each download that has a checksum right after it', () => {
    const lines = script.split('\n').map(l => l.trim())
    const after = (start: string) => lines[lines.findIndex(l => l.startsWith(start)) + 1]
    expect(after('download https://download.docker.com/')).toBe('checked /etc/apt/keyrings/docker.asc "$DOCKER_KEY_SHA256"')
    expect(after('download "https://github.com/nestybox/')).toBe('checked "$deb" "$SYSBOX_SHA256"')
    // The other two are Purgatorium's own files, of its release; a new download has to be sorted in here
    expect(lines.filter(l => /(^|do )download /.test(l))).toHaveLength(4)
    expect(read('.github/workflows/sysbox.yml')).toContain(`SYSBOX_SHA256: ${pinned('SYSBOX_SHA256')}\n`)
  })

  it("installs gVisor with this release's script, after sysbox, and tries a container on it", () => {
    const at = (s: string) => { const i = script.indexOf(s); expect(i, s).toBeGreaterThan(-1); return i }
    expect(at('download "${P9M_FILES}install-gvisor.sh"')).toBeGreaterThan(at('--runtime=sysbox-runc'))
    expect(at('bash "$gvisor/install-gvisor.sh"')).toBeGreaterThan(at('download "${P9M_FILES}install-gvisor.sh"'))
    expect(at('--runtime=gvisor')).toBeGreaterThan(at('bash "$gvisor/install-gvisor.sh"'))
    expect(release).toContain('scripts/install-gvisor.sh')
    expect(page).toContain('(`gvisor`)')
  })

  // YAML turns CRLF into LF by itself, but the #cloud-config line and Git's checkout are raw bytes
  it('has no CR in it', () => {
    expect(fs.readFileSync(path.join(root, 'scripts/windows-vm/cloud-init.yaml')).includes(13)).toBe(false)
    expect(read('.gitattributes')).toContain('scripts/windows-vm/cloud-init.yaml text eol=lf\n')
  })

  it('takes only files the release has, and holds no secret', () => {
    const files = /for f in ([^;]+); do download/.exec(script)![1].split(' ')
    for (const f of files) expect(release, f).toMatch(new RegExp(`cp .*\\b${f.replace('.', '\\.')}|> dist/${f.replace('.', '\\.')}`))
    expect(text).not.toMatch(/ADMIN_TOKEN|ADMIN_PASSWORD|SESSION_SECRET|chpasswd|passwd:|PRIVATE KEY/)
  })
})

// The script itself, its paths moved to a folder of the test and the programs that change the machine replaced by stubs
describe.skipIf(process.platform === 'win32')('the setup script, run', () => {
  const run = (stubs: Record<string, string> = {}, before: (dir: string) => void = () => {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-vm-'))
    try {
      for (const d of ['bin', 'etc/apt/keyrings', 'etc/apt/sources.list.d', 'home/ubuntu']) fs.mkdirSync(path.join(dir, d), { recursive: true })
      fs.writeFileSync(path.join(dir, 'etc/os-release'), 'VERSION_CODENAME=noble\n')
      const all: Record<string, string> = {
        'apt-get': '', 'apt-mark': '', usermod: '', chown: '', systemctl: '', docker: '', sleep: '', sha256sum: 'cat >/dev/null',
        dpkg: '[ "$1" != --print-architecture ] || echo amd64',
        install: 'for a; do :; done; mkdir -p "$a"',
        // install-gvisor.sh, which the VM runs, is a stub that says so
        curl: 'while [ $# -gt 0 ]; do [ "$1" != -o ] || case "$2" in */install-gvisor.sh) echo "echo install-gvisor.sh >> DIR/calls" > "$2";; *) echo file > "$2";; esac; shift; done',
        ...stubs,
      }
      for (const [name, body] of Object.entries(all)) {
        fs.writeFileSync(path.join(dir, 'bin', name), `#!/bin/bash\necho "${name} $*" >> "${dir}/calls"\n${body.replaceAll('DIR', dir)}\n`, { mode: 0o755 })
      }
      before(dir)
      // A new VM: neither Docker nor sysbox is there, whatever the machine that runs the tests has
      const moved = 'command() { return 1; }\n' + script.replace(/(^|[ =(])\/(etc|home)\//gm, `$1${dir}/$2/`)
      const r = spawnSync('bash', ['-c', moved], { encoding: 'utf8', env: { PATH: `${dir}/bin:${process.env.PATH}` } })
      const p9m = path.join(dir, 'home/ubuntu/p9m')
      return { status: r.status, out: r.stdout.trim(), err: r.stderr.trim(), calls: fs.readFileSync(path.join(dir, 'calls'), 'utf8'), files: fs.existsSync(p9m) ? fs.readdirSync(p9m).sort() : [] }
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  }

  it('ends with done, the files there and Docker held', () => {
    const r = run()
    expect(r).toMatchObject({ status: 0, files: ['check-host.sh', 'docker-compose.override.yml', 'docker-compose.yml', 'setup.sh'] })
    expect(r.out.endsWith('p9m VM setup: done')).toBe(true)
    expect(r.calls).toContain('apt-mark hold docker-ce docker-ce-cli containerd.io docker-compose-plugin')
    expect(r.calls).toContain('--runtime=sysbox-runc')
    expect(r.calls).toMatch(/^install-gvisor\.sh$[\s\S]*--runtime=gvisor/m)
  })

  it.each([
    ['a download', { curl: 'exit 22' }, 'curl'],
    ['a wrong checksum', { sha256sum: 'exit 1' }, 'checksum'],
    ['an install', { 'apt-get': '[[ "$*" != *docker-ce* ]]' }, 'apt-get -q install -y docker-ce='],
    ['the test container', { docker: '[ "$1" != run ]' }, 'test container'],
    ['gVisor\'s test container', { docker: '[[ "$*" != *runtime=gvisor* ]]' }, 'a test container on gVisor'],
  ])('%s that fails: FAILED, why, and no done', (_what, stubs, why) => {
    const r = run(stubs)
    expect(r.status).not.toBe(0)
    expect(r.err).toContain('p9m VM setup: FAILED')
    expect(r.err).toContain(why)
    expect(r.out).not.toContain('p9m VM setup: done')
    expect(r.files).toEqual([])
  })

  it('waits for a lock another program holds, but not over another failure', () => {
    const locked = run({ 'apt-get': 'n=$(cat DIR/n 2>/dev/null || echo 0); echo $((n + 1)) > DIR/n; [ "$n" -ge 2 ] || { echo "E: Could not get lock /var/lib/apt/lists/lock" >&2; exit 100; }' })
    expect(locked.status).toBe(0)
    expect(locked.calls.match(/^sleep 10$/gm)).toHaveLength(2)
    expect(run({ 'apt-get': 'echo "E: no such package" >&2; exit 100' }).calls).not.toContain('sleep')
  })

  it('leaves the files of a Purgatorium that is set up', () => {
    const r = run({}, dir => { fs.mkdirSync(path.join(dir, 'home/ubuntu/p9m')); fs.writeFileSync(path.join(dir, 'home/ubuntu/p9m/.env'), '') })
    expect(r).toMatchObject({ status: 0, files: ['.env'] })
  })
})

describe('docs/windows-vm.md', () => {
  it('updates sysbox to the pinned version, as the install page does', () => {
    // The same commands on both pages; tests/sysbox-upgrade.sh runs the install page's
    const steps = (doc: string) => [.../\*\*1\. Get ready[\s\S]*?look again\.\n/.exec(doc)![0].matchAll(/```bash\n[\s\S]*?```/g)].map(m => m[0])
    expect(steps(page)).toHaveLength(3)
    expect(steps(page)).toEqual(steps(read('docs/install.md')))
    for (const doc of [page, read('docs/install.md')]) {
      expect(doc).toContain(`/v${pinned('SYSBOX_VERSION')}/sysbox-ce_${pinned('SYSBOX_VERSION')}.linux_amd64.deb\n`)
      expect(doc).toContain(`echo "${pinned('SYSBOX_SHA256')}  sysbox-ce_`)
    }
    expect(read('check-host.sh')).toContain(`version_ge "$sysbox_version" ${pinned('SYSBOX_VERSION')};`)
  })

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
