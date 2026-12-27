import { describe, it, expect, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { refusedMountWarnings } from '../../services/dockerWarnings'
import { loginConfigErrors, loginConfigWarnings } from '../../services/login/config'
import { insecureConfigWarnings, hostMountWarnings, leftoverDindWarning, dockerRulesWarning, auditWarnings, egressWarnings, egressSettingsWarnings, egressNetMovedWarnings, hostAddressesWarning, gvisorHint } from '../../services/configWarnings'

describe('backups', () => {
  it('warns when a repository has no password', () => {
    expect(insecureConfigWarnings({ BACKUP_REPOSITORY: 's3:x' }).join()).toContain('BACKUP_PASSWORD')
    expect(insecureConfigWarnings({ BACKUP_REPOSITORY: 's3:x', BACKUP_PASSWORD: 'p' })).toEqual([])
  })
})

describe('the registry', () => {
  it('warns while anyone can pull', () => {
    expect(insecureConfigWarnings({ REGISTRY_PUBLIC_PULL: 'true' }).join()).toContain('REGISTRY_PUBLIC_PULL')
    expect(insecureConfigWarnings({}).join()).not.toContain('REGISTRY_PUBLIC_PULL')
    expect(insecureConfigWarnings({ ARCHIVE_KEEP: '3 months' }).join()).toContain('kept for ever')
    for (const v of ['', '0', 'off', 'forever', '90d']) expect(insecureConfigWarnings({ ARCHIVE_KEEP: v }).join(), v).not.toContain('ARCHIVE_KEEP')
  })
})

describe('the removed dind runtime', () => {
  it.each(['sysbox,dind', 'DIND', ' sysbox , dind '])('says it is gone while ALLOWED_RUNTIMES names it (%s)', v => {
    const text = insecureConfigWarnings({ ALLOWED_RUNTIMES: v }).join()
    expect(text).toContain('the dind runtime was removed')
    expect(text).toContain('ALLOWED_RUNTIMES')
  })
  it('says it is gone when DEFAULT_RUNTIME names it', () => {
    const text = insecureConfigWarnings({ DEFAULT_RUNTIME: 'Dind' }).join()
    expect(text).toContain('the dind runtime was removed')
    expect(text).toContain('DEFAULT_RUNTIME')
    expect(text).toContain('auto')
  })
  it.each([undefined, '', 'sysbox', 'sysbox,qemu', 'kata', 'all'])('says nothing otherwise (%s)', v => {
    expect(insecureConfigWarnings({ ALLOWED_RUNTIMES: v }).join()).not.toContain('dind')
  })
  it('names the sandboxes that still run on it: privileged, no longer updated', () => {
    expect(leftoverDindWarning([])).toBeNull()
    const text = leftoverDindWarning(['p9m-old', 'p9m-older'])!
    expect(text).toContain('p9m-old, p9m-older')
    expect(text).toContain('privileged')
    expect(text).toContain('export its app or archive it')
    expect(text).toContain('only be restored into itself')
    expect(text).not.toContain('delete')
    expect(leftoverDindWarning(['p9m-one'])).toContain('a sandbox still runs')
  })
})

describe('insecureConfigWarnings: what is left to the web', () => {
  it('nothing about the sign-in: p9m-login says it', () => {
    expect(insecureConfigWarnings({ ADMIN_TOKEN: 'abc123', SESSION_SECRET: 'change-me-to-a-long-random-string', ADMIN_USER: 'admin', ADMIN_PASSWORD: 'change-me', ADMIN_LOGIN: 'on' })).toEqual([])
  })
})

describe('loginConfigWarnings', () => {
  it('warns when ADMIN_TOKEN is the default "abc123"', () => {
    const warnings = loginConfigWarnings({ ADMIN_TOKEN: 'abc123' })
    expect(warnings.some(w => w.includes('ADMIN_TOKEN'))).toBe(true)
  })

  it('warns when SESSION_SECRET is the default placeholder', () => {
    const warnings = loginConfigWarnings({ SESSION_SECRET: 'change-me-to-a-long-random-string' })
    expect(warnings.some(w => w.includes('SESSION_SECRET'))).toBe(true)
  })

  it('warns when ADMIN_PASSWORD is the default "change-me"', () => {
    const warnings = loginConfigWarnings({ ADMIN_PASSWORD: 'change-me' })
    expect(warnings.some(w => w.includes('ADMIN_PASSWORD'))).toBe(true)
  })

  it('returns no warnings once all three are set to something else', () => {
    const warnings = loginConfigWarnings({
      ADMIN_TOKEN: 'a-real-secret',
      SESSION_SECRET: 'a-real-long-random-string',
      ADMIN_PASSWORD: 'a-real-password'
    })
    expect(warnings).toEqual([])
  })

  it('returns no warnings for an empty env (unset, not the insecure default)', () => {
    expect(loginConfigWarnings({})).toEqual([])
  })

  it('warns while the admin password sign-in is on (ADMIN_LOGIN=on)', () => {
    const on = loginConfigWarnings({ ADMIN_USER: 'admin', ADMIN_PASSWORD: 'a-real-password', ADMIN_LOGIN: 'on' })
    expect(on.some(w => w.includes('ADMIN_LOGIN is on'))).toBe(true)
    expect(loginConfigWarnings({ ADMIN_USER: 'admin', ADMIN_PASSWORD: 'a-real-password' })).toEqual([])
  })
})

describe('loginConfigErrors', () => {
  const strong = { ADMIN_TOKEN: 'x'.repeat(32), SESSION_SECRET: 'y'.repeat(64), ADMIN_USER: 'admin', ADMIN_PASSWORD: 'pw-strong', ADMIN_LOGIN: 'on' }

  it('blocks a public (https) start with default or example secrets', () => {
    const https = { PUBLIC_URL: 'https://p9m.example.com' }
    for (const [key, value] of [['ADMIN_TOKEN', 'abc123'], ['ADMIN_TOKEN', 'change-me-to-a-strong-secret'],
      ['SESSION_SECRET', 'change-me-to-a-long-random-string'], ['SESSION_SECRET', ''], ['ADMIN_PASSWORD', 'change-me']]) {
      const errors = loginConfigErrors({ ...https, ...strong, [key]: value })
      expect(errors.some(e => e.includes(key))).toBe(true)
    }
    const { SESSION_SECRET: _omit, ...noSecret } = strong
    expect(loginConfigErrors({ ...https, ...noSecret }).some(e => e.includes('SESSION_SECRET'))).toBe(true)
    expect(loginConfigErrors({ ...https, ...strong })).toEqual([])
    // With the admin's sign-in off, the example password cannot be used: not fatal
    expect(loginConfigErrors({ ...https, ...strong, ADMIN_PASSWORD: 'change-me', ADMIN_LOGIN: 'off' })).toEqual([])
  })

  it('never blocks a plain-http (local) start for its secrets', () => {
    expect(loginConfigErrors({ PUBLIC_URL: 'http://p9m.lvh.me', ADMIN_TOKEN: 'abc123' })).toEqual([])
    expect(loginConfigErrors({ ADMIN_TOKEN: 'abc123' })).toEqual([])
  })

  it('blocks OIDC open to anyone, on http too, unless OIDC_ALLOW_ANYONE=true', () => {
    const oidc = { OIDC_ISSUER: 'https://accounts.google.com', OIDC_CLIENT_ID: 'id', OIDC_CLIENT_SECRET: 'secret' }
    for (const url of ['http://p9m.lvh.me', 'https://p9m.example.com']) {
      expect(loginConfigErrors({ ...strong, PUBLIC_URL: url, ...oidc }).some(e => e.includes('OIDC_ALLOW_ANYONE'))).toBe(true)
    }
    expect(loginConfigErrors({ ...oidc, OIDC_ALLOW_ANYONE: 'yes' }).length).toBe(1)
    expect(loginConfigErrors({ ...oidc, OIDC_ALLOW_ANYONE: 'true' })).toEqual([])
    expect(loginConfigErrors({ ...oidc, OIDC_ALLOWED_DOMAINS: 'example.com' })).toEqual([])
    expect(loginConfigErrors({ ...oidc, OIDC_ALLOWED_EMAILS: 'guest@gmail.com' })).toEqual([])
    // Without OIDC nobody can sign in that way
    expect(loginConfigErrors({ OIDC_ISSUER: 'https://accounts.google.com' })).toEqual([])
  })
})

describe('hostMountWarnings', () => {
  it('nothing while HOST_MOUNT_ROOTS is unset or holds only fine directories', () => {
    expect(hostMountWarnings({})).toEqual([])
    expect(hostMountWarnings({ HOST_MOUNT_ROOTS: '/srv/shared,/data/projects' })).toEqual([])
  })
  it('names the entries left out, and a root of / (the whole host)', () => {
    const w = hostMountWarnings({ HOST_MOUNT_ROOTS: 'srv/shared,/a/../b,/' })
    expect(w.some(l => l.includes('srv/shared') && l.includes('/a/../b'))).toBe(true)
    expect(w.some(l => /HOST_MOUNT_ROOTS: \/ .*not taken.*name the folders themselves/.test(l))).toBe(true)
  })
})

describe("refusedMountWarnings: sandboxes that have a folder with Purgatorium's own files", () => {
  const folders = [{ path: '/srv/p9m', what: "Purgatorium's own folder" }]
  const m = (host: string) => ({ host, target: '/mnt/x', readonly: true })
  it('names each, the folder, and what to do; nothing for the others', () => {
    const w = refusedMountWarnings([{ name: 'p9m-a', mounts: [m('/srv/media'), m('/srv')] }, { name: 'p9m-b', mounts: [m('/srv/media')] }], folders)
    expect(w).toHaveLength(1)
    expect(w[0]).toContain('p9m-a')
    expect(w[0]).toContain('/srv holds /srv/p9m')
    expect(w[0]).toContain('Unmount it')
    // True with DOCKER_RULES=report or off too, where docker-filter refuses nothing
    expect(w[0]).toContain('with DOCKER_RULES=enforce (the default) docker-filter refuses to make the container anew')
    expect(refusedMountWarnings([], folders)).toEqual([])
  })
})

describe('loginConfigWarnings: .env.example admin token', () => {
  it('warns when ADMIN_TOKEN is the .env.example placeholder', () => {
    expect(loginConfigWarnings({ ADMIN_TOKEN: 'change-me-to-a-strong-secret' }).some(w => w.includes('ADMIN_TOKEN'))).toBe(true)
  })
})

describe('dockerRulesWarning: docker-filter is told not to refuse', () => {
  it('nothing to say when the rules are enforced (the default, and any value it does not know)', () => {
    expect(dockerRulesWarning({})).toBeNull()
    expect(dockerRulesWarning({ DOCKER_RULES: 'enforce' })).toBeNull()
    expect(dockerRulesWarning({ DOCKER_RULES: 'Off' })).toBeNull()
  })
  it('report: nothing is refused, only logged', () => {
    expect(dockerRulesWarning({ DOCKER_RULES: 'report' })).toBe('[security] WARNING: DOCKER_RULES=report: docker-filter refuses nothing Purgatorium asks Docker, it only logs what it would refuse (a break-in into Purgatorium gives the host). Set DOCKER_RULES=enforce (or remove the line) once you no longer need it.')
  })
  it('off: nothing is checked', () => {
    expect(dockerRulesWarning({ DOCKER_RULES: 'off' })).toBe('[security] WARNING: DOCKER_RULES=off: docker-filter checks nothing Purgatorium asks Docker (a break-in into Purgatorium gives the host). Set DOCKER_RULES=enforce (or remove the line) once you no longer need it.')
  })
})

describe('auditWarnings', () => {
  it('nothing to say by default, with forever or a duration', () => {
    expect(auditWarnings({})).toEqual([])
    expect(auditWarnings({ AUDIT_KEEP: 'forever', AUDIT_LOG: 'on' })).toEqual([])
    expect(auditWarnings({ AUDIT_KEEP: '90d' })).toEqual([])
  })
  it('names an AUDIT_KEEP that is not a duration', () => {
    expect(auditWarnings({ AUDIT_KEEP: 'abc' })).toEqual(['WARNING: AUDIT_KEEP: "abc" is not a duration: 365d is used.'])
    expect(auditWarnings({ AUDIT_KEEP: '0d' })).toHaveLength(1)
  })
  it('names an AUDIT_SYSLOG that does not parse', () => {
    expect(auditWarnings({ AUDIT_SYSLOG: 'http://logs:514' })).toEqual(['WARNING: AUDIT_SYSLOG: "http://logs:514" is not udp://, tcp:// or tls:// with a host and a port: nothing is forwarded.'])
    expect(auditWarnings({ AUDIT_SYSLOG: 'tcp://logs' })).toHaveLength(1)
    expect(auditWarnings({ AUDIT_SYSLOG: 'tls://logs:6514' })).toEqual([])
    expect(auditWarnings({ AUDIT_SYSLOG: '' })).toEqual([])
  })
  it('hides the user and password in an AUDIT_SYSLOG it names', () => {
    expect(auditWarnings({ AUDIT_SYSLOG: 'tcp://admin:s3cret@logs:601' })).toEqual(['WARNING: AUDIT_SYSLOG: "tcp://***@logs:601" is not udp://, tcp:// or tls:// with a host and a port: nothing is forwarded.'])
    expect(auditWarnings({ AUDIT_SYSLOG: 'https://a:b@x/y@z' }).join()).not.toContain('a:b')
  })
  it('hides a password whatever it contains', () => {
    const cases: [string, string, string][] = [   // value, password, what is shown
      ['tcp://u:pa/ss@host:601', 'pa/ss', 'tcp://***@host:601'],
      ['tcp://u:p@ss@host:601', 'p@ss', 'tcp://***@host:601'],
      ['tls://u:p#ss@host:6514', 'p#ss', 'tls://***@host:6514'],
      ['udp://u:p?ss@host:514', 'p?ss', 'udp://***@host:514'],
      ['tcp://u:p//ss@host:601', 'p//ss', 'tcp://***@host:601'],
      ['tcp://u:p ss@host:601', 'p ss', 'tcp://***@host:601'],
      ['tcp://u:p\nss@host:601', 'p\nss', 'tcp://***@host:601'],
      ['user:secretpw@host:514', 'secretpw', '***@host:514'],
      ['//user:secretpw@host:514', 'secretpw', '//***@host:514'],
      ['not a url user:secretpw@ at all', 'secretpw', '***@ at all'],
    ]
    for (const [value, password, shown] of cases) {
      const [w] = auditWarnings({ AUDIT_SYSLOG: value })
      expect(w, value).toBe(`WARNING: AUDIT_SYSLOG: "${shown}" is not udp://, tcp:// or tls:// with a host and a port: nothing is forwarded.`)
      for (const part of [password, ...password.split(/[/@#? \n]+/).filter(p => p.length > 1)]) expect(w, value).not.toContain(part)
    }
  })
  it('prints a value with no @ as it is', () => {
    expect(auditWarnings({ AUDIT_SYSLOG: 'http://logs/x?y#z' })).toEqual(['WARNING: AUDIT_SYSLOG: "http://logs/x?y#z" is not udp://, tcp:// or tls:// with a host and a port: nothing is forwarded.'])
  })
  it('says when the log is off', () => {
    expect(auditWarnings({ AUDIT_LOG: 'off' })).toEqual(['WARNING: AUDIT_LOG is off: nothing records who does what on this server.'])
  })
})

describe('egressWarnings', () => {
  it('none by default, and for good addresses and ranges', () => {
    expect(egressWarnings({})).toEqual([])
    expect(egressWarnings({ EGRESS_NET: '10.99', HOST_ADDRESSES: '203.0.113.7, 198.51.100.0/24' })).toEqual([])
  })
  it('a bad EGRESS_NET: one warning that nothing is filtered', () => {
    const w = egressWarnings({ EGRESS_NET: '192.168' })
    expect(w).toHaveLength(1)
    expect(w[0]).toMatch(/EGRESS_NET/)
  })
  it('a HOST_ADDRESSES entry that is not an address or range, or has a port: named and left out', () => {
    const w = egressWarnings({ HOST_ADDRESSES: '203.0.113.7,host.example.com,1.2.3.4:22,300.1.1.1,0.0.0.0/0' })
    expect(w).toHaveLength(1)
    expect(w[0]).toMatch(/HOST_ADDRESSES/)
    for (const bad of ['host.example.com', '1.2.3.4:22', '300.1.1.1', '0.0.0.0/0']) expect(w[0]).toContain(bad)
    expect(w[0]).not.toContain('203.0.113.7')
  })
})

describe('egressNetMovedWarnings', () => {
  it('none while every gateway is in EGRESS_NET', () => {
    expect(egressNetMovedWarnings({}, [{ name: 'p9m-a', ip: '10.214.1.0' }])).toEqual([])
    expect(egressNetMovedWarnings({ EGRESS_NET: '10.99' }, [{ name: 'p9m-a', ip: '10.99.1.3' }])).toEqual([])
  })
  it('a gateway outside EGRESS_NET: one warning naming them, that changing it later is not supported', () => {
    const w = egressNetMovedWarnings({ EGRESS_NET: '10.99' }, [{ name: 'p9m-a', ip: '10.214.1.0' }, { name: 'p9m-b', ip: '10.99.1.1' }, { name: 'p9m-c', ip: '10.214.1.1' }])
    expect(w).toHaveLength(1)
    expect(w[0]).toMatch(/EGRESS_NET/)
    expect(w[0]).toContain('p9m-a')
    expect(w[0]).toContain('p9m-c')
    expect(w[0]).not.toContain('p9m-b')
  })
  it('a bad EGRESS_NET: nothing more (egressWarnings says it)', () => {
    expect(egressNetMovedWarnings({ EGRESS_NET: '192.168' }, [{ name: 'p9m-a', ip: '10.214.1.0' }])).toEqual([])
  })
})

describe('egressSettingsWarnings', () => {
  it('none while data/egress.json reads; a damaged one says what is in force', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-egress-warn-'))
    const file = path.join(dir, 'egress.json')
    const old = process.env.EGRESS_SETTINGS_FILE
    process.env.EGRESS_SETTINGS_FILE = file
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(egressSettingsWarnings()).toEqual([])
      fs.writeFileSync(file, 'not json')
      const w = egressSettingsWarnings()
      expect(w).toHaveLength(1)
      expect(w[0]).toMatch(/^WARNING: .*damaged/)
    } finally {
      log.mockRestore()
      if (old === undefined) delete process.env.EGRESS_SETTINGS_FILE; else process.env.EGRESS_SETTINGS_FILE = old
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

// I4: with the firewall on, an empty HOST_ADDRESSES leaves the host's public addresses ordinary ones outside
describe('hostAddressesWarning', () => {
  it('empty, or nothing usable in it: a warning that says what it means and how to fill it in', () => {
    for (const v of [undefined, '', ' , ', 'not-an-address', '203.0.113.7:22']) {
      const w = hostAddressesWarning({ HOST_ADDRESSES: v })
      expect(w, String(v)).toMatch(/^WARNING: HOST_ADDRESSES is empty: .*setup\.sh.*HOST_ADDRESSES in \.env/)
    }
  })
  it('one address or range is enough', () => {
    expect(hostAddressesWarning({ HOST_ADDRESSES: '203.0.113.7' })).toBeNull()
    expect(hostAddressesWarning({ HOST_ADDRESSES: 'junk, 10.0.0.0/8' })).toBeNull()
  })
})

describe('gVisor is the default, and new sandboxes do not run on it', () => {
  const linux = { defaultRuntime: 'sysbox', desktop: false, runtimes: ['runc', 'sysbox-runc'] }
  const bare = { ...linux, runtimes: ['runc'] }
  it('a Linux server without it: install-gvisor.sh is named', () => {
    for (const env of [{}, { DEFAULT_RUNTIME: 'auto' }, { DEFAULT_RUNTIME: 'dind' }, { ALLOWED_RUNTIMES: 'sysbox,gvisor' }]) {
      const hint = gvisorHint(env, linux)
      expect(hint, JSON.stringify(env)).toMatch(/run on sysbox, not on gVisor.*scripts\/install-gvisor\.sh/)
      expect(hint).not.toContain('ALLOWED_RUNTIMES')
    }
  })
  it('left out by ALLOWED_RUNTIMES: the word to add', () => {
    expect(gvisorHint({ ALLOWED_RUNTIMES: 'sysbox' }, linux)).toMatch(/add gvisor to ALLOWED_RUNTIMES.*scripts\/install-gvisor\.sh/)
  })
  it('without sysbox either: no sandbox can be created, and gVisor is named first', () => {
    const hint = gvisorHint({}, bare)!
    expect(hint).toMatch(/^No new sandbox can be created with the default runtime: neither gVisor nor sysbox is installed.*scripts\/install-gvisor\.sh.*or sysbox/)
    expect(hint).not.toContain('run on sysbox')
    expect(gvisorHint({ ALLOWED_RUNTIMES: 'sysbox' }, bare)).toMatch(/^No new sandbox can be created.*add gvisor to ALLOWED_RUNTIMES/)
  })
  it('sysbox not allowed: nothing runs on it, so that is not said', () => {
    expect(gvisorHint({ ALLOWED_RUNTIMES: 'kata' }, linux)).toBeNull()
    const hint = gvisorHint({ ALLOWED_RUNTIMES: 'gvisor,kata' }, linux)!
    expect(hint).toMatch(/does not allow sysbox: a create without a runtime is refused.*install-gvisor\.sh/)
    expect(hint).not.toContain('run on sysbox')
  })
  it('nothing: on gVisor, with a DEFAULT_RUNTIME of the operator\'s own, or on Docker Desktop', () => {
    expect(gvisorHint({}, { ...linux, defaultRuntime: 'gvisor' })).toBeNull()
    expect(gvisorHint({ DEFAULT_RUNTIME: 'sysbox' }, linux)).toBeNull()
    expect(gvisorHint({}, { ...bare, defaultRuntime: 'qemu', desktop: true })).toBeNull()
  })
})
