import { fakeWeb, scriptLogin } from '../helpers/fakeWeb'
import { describe, it, expect, vi } from 'vitest'
import { CLONE_IMAGE } from '../../services/dockerFilter/p9mRules'
import { isHelperCommand, isHelperEnv, isHelperTarget, newMachineIdScript, SYS_ADMIN_PROFILE } from '../../services/helperCommands'
// @ts-expect-error a plain .mjs script
import { unpackScript, packArgs, seccompProblem, SECRETS_IN_DOCKER_DATA, imageProblem, lockProblem, volumeExcludes, portsOfCopy, volumeList, volumesIn, missingOverlays, reportFailure, egressForCopy, egressForPack, copyOwner, startAgain, mountsLeft, diskForCopy, noRoom, extrasToShow } from '../../scripts/clone-sandbox.mjs'
import { mountsLeft as restoreMountsLeft } from '../../services/backup/restore'
import { forCopy, parseState } from '../../services/egress/state'

// Running the script against a volume is covered by tests/clone-sandbox.sh (e2e)
describe('the script that loads a copied volume', () => {
  const script: string = unpackScript()

  it('extracts with the attributes, owners and modes the copy was made with', () => {
    expect(script).toContain("'--xattrs' '--xattrs-include=*' '--numeric-owner'")
    expect(script).toContain('-xzf - -C /data')
  })

  it("a VM's /etc and /var: its machine-id is not the source's; no other volume is touched", () => {
    expect(unpackScript('system_etc')).toBe(`${script}; ${newMachineIdScript('system_etc', '/data')}`)
    expect(unpackScript('system_var')).toBe(`${script}; ${newMachineIdScript('system_var', '/data')}`)
    for (const s of ['docker_data', 'system_usr', 'system_opt', 'sandbox_home', 'my_system_etc']) expect(unpackScript(s), s).toBe(script)
  })

  it('then drops device nodes other than the 0:0 whiteout', () => {
    expect(script).toContain(`find /data \\( -type b -o -type c \\) -exec sh -c 'for f; do [ "$(stat -c %t:%T "$f")" = 0:0 ] || rm -f "$f"; done' _ {} +`)
    expect(script.indexOf('stat -c')).toBeGreaterThan(script.indexOf('-xzf'))
  })
})

it("a copy holds a VM's system folders once: through their overlays, not the volume behind them too", () => {
  expect(volumeList('p9m-a')).toContain('{{.Name}} {{.Label "p9m.system"}}')
  expect(volumesIn('p9m-a_system p9m\np9m-a_system_etc \np9m-a_sandbox_root \n')).toEqual(['p9m-a_system_etc', 'p9m-a_sandbox_root'])
})

it("a copy's disk limit: the admin's, more when its data needs more, none when it had the server's", () => {
  const G = 1024 ** 3, file = (limit?: string) => `services:\n  sandbox:\n    image: x\n${limit ? `    labels:\n      p9m.disk_limit: ${limit}\n` : ''}`
  expect(diskForCopy(file(), { used: 5 * G, limit: 20 * G })).toBeNull()
  expect(diskForCopy(file('51200m'), { used: 5 * G, limit: 50 * G })).toBe(50 * G)
  expect(diskForCopy(file(), { used: 25 * G, limit: 20 * G })).toBe(27 * G)
  expect(diskForCopy(file('51200m'), undefined)).toBe(50 * G)
  expect(noRoom('tar: x: Cannot write: Disk quota exceeded')).toContain('--disk 50g')
  expect(noRoom('tar: x: Cannot write: No space left on device')).toContain("server's disk is full")
  expect(noRoom('gzip: stdin: not in gzip format')).toBeNull()
})

it("system folders that would not be in the copy: refused, not left out", () => {
  const file = 'name: p9m-a\nvolumes:\n  docker_data:\n  system: {labels: {p9m.system: p9m}}\n  system_etc: {driver: local, driver_opts: {type: overlay, device: overlay, o: "lowerdir=/b"}}\n  system_usr:\n    driver_opts:\n      type: overlay\n'
  expect(missingOverlays('p9m-a', file, ['p9m-a_docker_data', 'p9m-a_system_etc', 'p9m-a_system_usr'])).toEqual([])
  expect(missingOverlays('p9m-a', file, ['p9m-a_docker_data', 'p9m-a_system_etc'])).toEqual(['p9m-a_system_usr'])
  expect(missingOverlays('p9m-a', 'services: {}\n', [])).toEqual([])
})

describe('the tar that saves a volume', () => {
  it('keeps a sparse file sparse, and leaves both secrets folders out, whatever the runtime', () => {
    expect(SECRETS_IN_DOCKER_DATA).toEqual(['./claude_secrets', './volumes/claude_secrets'])
    const args: string[] = packArgs('p9m-a_docker_data', SECRETS_IN_DOCKER_DATA)
    expect(args).toContain('--sparse')
    expect(args).toContain('--exclude=./claude_secrets')
    expect(args).toContain('--exclude=./volumes/claude_secrets')
  })

  it('its container says what it is (p9m.helper=clone): docker-filter gives SYS_ADMIN to that helper only, on the image its rules name', () => {
    const args: string[] = packArgs('p9m-a_docker_data', [])
    expect(args.slice(0, 6)).toEqual(['run', '--rm', '--log-driver', 'none', '--label', 'p9m.helper=clone'])
    // Docker's init sets the terminal's process group, which the seccomp profile refuses: no such container ever starts
    expect(args).not.toContain('--init')
    expect(args).toContain(CLONE_IMAGE)
  })

  it('with the seccomp profile that takes mount and namespaces from SYS_ADMIN, and no other security option', () => {
    const args: string[] = packArgs('p9m-a_docker_data', [])
    expect(args.filter((_, i) => args[i - 1] === '--security-opt')).toEqual([`seccomp=${SYS_ADMIN_PROFILE}`])
  })

  it('not on a Docker without seccomp, or one that does not say', () => {
    for (const ok of ['["name=apparmor","name=seccomp,profile=builtin"]\n', '["name=seccomp,profile=unconfined"]']) expect(seccompProblem(ok)).toBeNull()
    for (const none of ['["name=apparmor"]', '[]', 'null\n']) expect(seccompProblem(none)).toBe("This host's Docker has no seccomp: a copy would run with rights Purgatorium does not give it (docs: Security)")
    expect(seccompProblem('')).toContain('did not say')
  })

  it('leaves out the secrets of docker_data, and a VM disk\'s apt cache, /var/tmp and journal', () => {
    expect(volumeExcludes('docker_data')).toEqual(SECRETS_IN_DOCKER_DATA)
    expect(volumeExcludes('sandbox_var')).toEqual(['./cache/apt/*', './tmp/*', './log/journal/*'])
    expect(volumeExcludes('sandbox_opt')).toEqual([])
  })

  it("a copy of a qemu sandbox is refused by a server whose image for it differs, with the existing message", () => {
    expect(imageProblem('foxglove-qemu:1', 'foxglove-dind:1')).toBe('the copy is of image foxglove-qemu:1, this server makes foxglove-dind:1: bring both servers to the same Purgatorium version')
    expect(imageProblem('foxglove-qemu:1', 'foxglove-qemu:1')).toBeNull()
  })
})

// docker-filter knows the script's two commands on its own (services/helperCommands.ts): the script cannot load it
describe('what docker-filter lets the clone helper run', () => {
  const clone = (cmd: string[]) => isHelperCommand('clone', { entrypoint: null, cmd })
  const packed = (exclude: string[]): string[] => { const args: string[] = packArgs('p9m-a_docker_data', exclude); return args.slice(args.indexOf(CLONE_IMAGE) + 1) }

  it('the script\'s own pack and unpack', () => {
    for (const suffix of ['docker_data', 'sandbox_var', 'system_var', 'sandbox_opt']) expect(clone(packed(volumeExcludes(suffix))), suffix).toBe(true)
    for (const s of ['docker_data', 'system_etc', 'system_var', 'system_usr', 'sandbox_etc', 'sandbox_var']) expect(clone(['sh', '-c', unpackScript(s)]), s).toBe(true)
  })
  it('with its volume where it puts it, and no environment', () => {
    const args: string[] = packArgs('p9m-a_docker_data', [])
    expect(args.filter((_, i) => args[i - 1] === '-v')).toEqual(['p9m-a_docker_data:/data:ro'])
    expect(isHelperTarget('clone', '/data')).toBe(true)
    expect(args).not.toContain('-e')
    expect(isHelperEnv('clone', false, ['PATH=/data/bin'])).toBe(false)
  })
  it('nothing else', () => {
    for (const cmd of [
      [], ['sh', '-c', 'id'], ['sh', '-c', `${unpackScript()}; id`], ['sh', '-c', `${unpackScript('system_etc')}; id`], ['sh', '-c', unpackScript(), 'x'], [...packed([]), '/etc'], packed(['/etc']), packed(['./../x']),
      packed([]).map(w => (w === '/data' ? '/' : w)), ['tar', '--to-command=sh', ...packed([]).slice(1)], packed([]).filter(w => w !== '--sparse'),
    ]) expect(clone(cmd), cmd.join(' ')).toBe(false)
    expect(isHelperCommand('clone', { entrypoint: ['sh'], cmd: packed([]) })).toBe(false)
  })
})

// A VM sandbox's apps are its declared ports: the copy carries them, and the new sandbox gets them (PUT /ports)
describe('the declared ports of a copy', () => {
  it('are the manifest\'s list; none for a copy without one (a Docker sandbox, or an older copy)', () => {
    const ports = [{ port: 8080, name: 'web', type: 'http' }]
    expect(portsOfCopy({ ports })).toEqual(ports)
    expect(portsOfCopy({})).toBeNull()
    expect(portsOfCopy({ ports: [] })).toBeNull()
    expect(portsOfCopy({ ports: 'web' })).toBeNull()
  })
})

// The script cannot load the TS: its forCopy is its own, and must give what services/egress/state.ts gives
describe('the outgoing rules of a copy', () => {
  const RULES = {
    mode: 'monitor', privateOpen: true, baseList: false, gateway: false,
    entries: [
      { host: 'example.org', by: 'a@b.c', role: 'user', at: '2026-12-01T00:00:00.000Z' },
      { host: '*.npmjs.org', port: 443, by: 'a@b.c', role: 'user', at: '2026-12-01T00:00:00.000Z', until: '2026-12-02T00:00:00.000Z' },
      { host: '10.0.0.5', port: 5432, by: 'boss@x', role: 'admin', at: '2026-12-01T00:00:00.000Z' },
    ],
  }
  it("what services/egress/state.ts's forCopy gives: no admin entry, no private open, behind its gateway; monitor only where the owner may", () => {
    for (const owner of [{ mayMonitor: true, newMode: 'block' as const }, { mayMonitor: false, newMode: 'block' as const }, { mayMonitor: false, newMode: 'monitor' as const }]) {
      const text = JSON.stringify(RULES)
      expect(egressForCopy(text, owner)).toEqual(forCopy(parseState(text), owner))
      const block = JSON.stringify({ ...RULES, mode: 'block', baseList: true, gateway: true })
      expect(egressForCopy(block, owner)).toEqual(forCopy(parseState(block), owner))
    }
    expect(egressForCopy(JSON.stringify(RULES), { mayMonitor: false, newMode: 'block' })!.mode).toBe('block')
  })
  it('at the pack (no owner known yet): a monitor-mode source keeps monitor, without what the admin gave; the unpack decides', () => {
    const packed = egressForPack(JSON.stringify(RULES))
    expect(packed).toEqual({ ...forCopy(parseState(JSON.stringify(RULES)), { mayMonitor: true, newMode: 'block' }), mode: 'monitor' })
    expect(egressForCopy(JSON.stringify(packed), { mayMonitor: false, newMode: 'block' })!.mode).toBe('block')
    expect(egressForPack('')).toBeNull()
  })
  it("copyOwner: the admin may use monitor mode; an owner as the web's settings say (none had, or a problem: may not)", () => {
    const off = { base: [], never: [], new_mode: 'monitor', owners_may_monitor: false }
    expect(copyOwner('admin', {}, off)).toEqual({ mayMonitor: true, newMode: 'monitor' })
    expect(copyOwner('Boss@X.test', { OIDC_ADMIN_EMAILS: 'boss@x.test' }, off)).toEqual({ mayMonitor: true, newMode: 'monitor' })
    expect(copyOwner('a@x.test', {}, off)).toEqual({ mayMonitor: false, newMode: 'monitor' })
    expect(copyOwner('a@x.test', {}, { new_mode: 'block', owners_may_monitor: true })).toEqual({ mayMonitor: true, newMode: 'block' })
    expect(copyOwner('a@x.test', {}, null)).toEqual({ mayMonitor: false, newMode: 'block' })
    expect(copyOwner('a@x.test', {}, { new_mode: 'monitor', owners_may_monitor: true, problem: 'damaged' })).toEqual({ mayMonitor: false, newMode: 'block' })
    expect(copyOwner('admin', {}, null)).toEqual({ mayMonitor: true, newMode: 'block' })
  })
  it('none, or damaged: null (the copy keeps those of a new sandbox)', () => {
    for (const t of ['', '{"mode":', 'null', '[]', '{"mode":"open","baseList":true,"entries":[]}', '{"mode":"block","entries":[]}', '{"mode":"block","baseList":true,"entries":{}}']) expect(egressForCopy(t, { mayMonitor: true, newMode: 'block' }), t).toBeNull()
  })
})

describe("the passwords the source's template generated, in the copy's panel", () => {
  const COPY = { source: 'p9m-shop', instance: 'shop', owner: 'a@b.c', extras: { portainer_password: 's3cret', portainer_url: 'http://shop-portainer.old.test' } }
  const ENV = { HOST_DOMAIN: 'p9m.test', PUBLIC_URL: 'https://p9m.test', OIDC_ADMIN_EMAILS: 'boss@x' }
  const SHOWN = { portainer_password: 's3cret', portainer_url: 'https://new-portainer.p9m.test' }

  it("for the source's owner, and for an admin, who sees them in the source's too", () => {
    for (const owner of ['a@b.c', 'admin', 'boss@x']) expect(extrasToShow(COPY, { raw: 'new', owner }, ENV), owner).toEqual({ extras: SHOWN, note: null })
  })
  it('not for another user: they still open the source; that is said, without them', () => {
    const { extras, note } = extrasToShow(COPY, { raw: 'new', owner: 'eve@x' }, ENV)
    expect(extras).toBeNull()
    expect(note).toMatch(/a@b\.c.*still open p9m-shop/)
    expect(note).not.toContain('s3cret')
    expect(extrasToShow(COPY, { raw: 'new', owner: undefined }, ENV).extras).toBeNull()
  })
  it('a source without any: nothing to show, nothing to say', () => {
    for (const owner of ['a@b.c', 'eve@x']) expect(extrasToShow({ ...COPY, extras: {} }, { raw: 'new', owner }, ENV)).toEqual({ extras: null, note: null })
  })
  it('a copy made before it held them, or with something else there: said', () => {
    for (const extras of [undefined, null, 'x', [], { p: 1 }]) expect(extrasToShow({ ...COPY, extras }, { raw: 'new', owner: 'a@b.c' }, ENV)).toEqual({ extras: null, note: expect.stringMatching(/does not hold/) })
  })
})

describe('a copy that fails on the way', () => {
  it('is reported as failed with why (a full disk, a tar that fails), and the error goes on', async () => {
    const sent: unknown[] = []
    const { socket, close } = await fakeWeb((req, body) => { if (req.url === '/audit/events') sent.push(JSON.parse(body)); return [200, {}] })
    const lg = await scriptLogin()
    vi.stubEnv('P9M_WEB_SOCKET', socket); vi.stubEnv('P9M_LOGIN_SCRIPTS_SOCKET', lg.socket)
    try {
      const target = { kind: 'sandbox', name: 'p9m-a', owner: 'a@x.test' }
      await expect(reportFailure({ action: 'sandbox.copy.pack', target, detail: { copy: 'c1' } }, async () => { throw new Error('tar: write error: No space left on device') }))
        .rejects.toThrow('No space left')
      expect(await reportFailure({ action: 'sandbox.copy.unpack', target }, async () => 7)).toBe(7)
    } finally { vi.unstubAllEnvs(); await close(); await lg.close() }
    expect(sent).toEqual([{ action: 'sandbox.copy.pack', outcome: 'failed', target: { kind: 'sandbox', name: 'p9m-a', owner: 'a@x.test' }, detail: { copy: 'c1', why: 'tar: write error: No space left on device' } }])
  })
})

describe('the source, started again after its copy', () => {
  it('a start that is refused, or whose call fails: said, and what the copy did stays what it was', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await startAgain('p9m-a', async () => ({ status: 200, json: {} }))
      expect(errors).not.toHaveBeenCalled()
      await startAgain('p9m-a', async () => ({ status: 409, json: { error: 'no room' } }))
      await startAgain('p9m-a', async () => { throw new Error('p9m-login is not listening\x1b[2J') })
      expect(errors.mock.calls.map(c => c[0])).toEqual(['clone-sandbox: p9m-a did not start again: no room', 'clone-sandbox: p9m-a did not start again: p9m-login is not listening?[2J'])
    } finally { vi.restoreAllMocks() }
  })
})

describe('the host folders that a copy comes without', () => {
  it('are said as a restore says them (services/backup/restore.ts, which this script cannot load)', () => {
    const mounts = [{ host: '/srv/a b', target: '/mnt/a', readonly: true }, { host: '/srv/c', target: '/mnt/c', readonly: false }]
    expect(mountsLeft(mounts)).toBe("Its host mounts were not made, since this server's folders may differ (Mounts in its panel): /srv/a b at /mnt/a (read-only), /srv/c at /mnt/c")
    expect(mountsLeft(mounts)).toBe(restoreMountsLeft(mounts))
    expect([mountsLeft([]), restoreMountsLeft([])]).toEqual([null, null])
  })
  it('a copy made before it had them, or with something else there: nothing', () => {
    for (const m of [undefined, null, 'x', [null, 5, { host: 1, target: '/x' }]]) expect(mountsLeft(m)).toBeNull()
  })
})

describe('copying a locked sandbox', () => {
  it('not while it runs: the stop for the copy would leave it asleep; asleep it copies as any', () => {
    const locked = { role: 'user', by: 'a@x', at: 'x' }
    expect(lockProblem({ name: 'p9m-a', status: 'running', locked })).toMatch(/^p9m-a is locked: .*Unlock it first/)
    expect(lockProblem({ name: 'p9m-a', status: 'deep_sleep', locked })).toBeNull()
    expect(lockProblem({ name: 'p9m-a', status: 'running' })).toBeNull()
  })
})
