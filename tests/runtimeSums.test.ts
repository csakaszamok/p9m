import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

/** A runtime's version is not raised without its sums: the installers, the documentation and check-host.sh say the same */
const read = (f: string) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n')
const rows = /^RELEASED='\n([^']*)^'$/m.exec(read('check-host.sh'))![1].trim().split('\n').map(l => {
  const [runtime, version, arch, what, sum] = l.split(' ')
  return { runtime, version, arch, what, sum }
})
const version = (runtime: string) => {
  const all = [...new Set(rows.filter(r => r.runtime === runtime).map(r => r.version))]
  expect(all, `${runtime}: one version`).toHaveLength(1)
  return all[0]
}
const download = (runtime: string, arch: string) => rows.find(r => r.runtime === runtime && r.arch === arch && r.what === 'download')?.sum
const ARCHES = ['x86_64', 'aarch64']
const KATA = ['cloud-hypervisor', 'image', 'kernel', 'qemu', 'shim', 'virtiofsd']
const PROGRAMS: Record<string, string[]> = {
  gvisor: ['runsc', ...['checkpointgofer', 'gvisor-proc-umounter', 'gvisor-sentry-prewarmer', 'gvisor_sentry', 'runsc-fd-parking', 'runsc-metric-server', 'runsc-netgofer'].map(f => `gvisor-bin/${f}`)],
  sysbox: ['sysbox-fs', 'sysbox-mgr', 'sysbox-runc'],
  kata: KATA,
}

describe("check-host.sh's sums of the released programs", () => {
  it.each(Object.keys(PROGRAMS))('%s: every program, for x86_64 and aarch64', runtime => {
    for (const arch of ARCHES) {
      const of = rows.filter(r => r.runtime === runtime && r.arch === arch && r.what !== 'download')
      expect([...new Set(of.map(r => r.what))].sort(), arch).toEqual([...PROGRAMS[runtime]].sort())
      for (const r of of) expect(r.sum, `${arch} ${r.what}`).toMatch(/^[0-9a-f]{64}$/)
      expect(download(runtime, arch), arch).toMatch(runtime === 'gvisor' ? /^[0-9a-f]{128}$/ : /^[0-9a-f]{64}$/)
    }
    expect(rows.filter(r => !PROGRAMS[r.runtime])).toEqual([])
  })
  it('gVisor: the version and the download are those of scripts/install-gvisor.sh', () => {
    const script = read('scripts/install-gvisor.sh')
    expect(/^GVISOR_VERSION=(\S+)$/m.exec(script)![1]).toBe(version('gvisor'))
    for (const arch of ARCHES) expect(new RegExp(`^GVISOR_SHA512_${arch}=(\\S+)$`, 'm').exec(script)![1], arch).toBe(download('gvisor', arch))
  })
  it('Kata: the version and the downloads are those of scripts/install-kata.sh', () => {
    const script = read('scripts/install-kata.sh')
    const pinned = /^KATA_VERSION=\$\{KATA_VERSION:-([^}]+)\}$/m.exec(script)![1]
    expect(pinned).toBe(version('kata'))
    for (const [arch, name] of [['x86_64', 'amd64'], ['aarch64', 'arm64']]) {
      expect(new RegExp(`^KATA_SHA256_${pinned.replaceAll('.', '_')}_${name}=(\\S+)$`, 'm').exec(script)?.[1], arch).toBe(download('kata', arch))
    }
  })
  it('sysbox: the version and the package are those of the documentation and of CI', () => {
    const v = version('sysbox'), sum = download('sysbox', 'x86_64')!
    for (const file of ['docs/install.md', 'docs/windows-vm.md']) {
      expect(read(file), file).toContain(`echo "${sum}  sysbox-ce_${v}.linux_amd64.deb" | sha256sum -c -`)
    }
    const ci = read('.github/workflows/sysbox.yml')
    expect(ci).toContain(`SYSBOX_VERSION: ${v}\n`)
    expect(ci).toContain(`SYSBOX_SHA256: ${sum}\n`)
  })
})
