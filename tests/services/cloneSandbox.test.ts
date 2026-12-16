import { describe, it, expect, vi } from 'vitest'
import { CLONE_IMAGE } from '../../services/dockerFilter/p9mRules'
// @ts-expect-error a plain .mjs script
import { unpackScript, packArgs, SECRETS_IN_DOCKER_DATA, imageProblem, lockProblem, volumeExcludes, portsOfCopy, reportFailure } from '../../scripts/clone-sandbox.mjs'

// Running the script against a volume is covered by tests/clone-sandbox.sh (e2e)
describe('the script that loads a copied volume', () => {
  const script: string = unpackScript()

  it('extracts with the attributes, owners and modes the copy was made with', () => {
    expect(script).toContain("'--xattrs' '--xattrs-include=*' '--numeric-owner'")
    expect(script).toContain('-xzf - -C /data')
  })

  it('then drops device nodes other than the 0:0 whiteout', () => {
    expect(script).toContain(`find /data \\( -type b -o -type c \\) -exec sh -c 'for f; do [ "$(stat -c %t:%T "$f")" = 0:0 ] || rm -f "$f"; done' _ {} +`)
    expect(script.indexOf('stat -c')).toBeGreaterThan(script.indexOf('-xzf'))
  })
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
    expect(args.slice(0, 4)).toEqual(['run', '--rm', '--label', 'p9m.helper=clone'])
    expect(args).toContain(CLONE_IMAGE)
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

describe('a copy that fails on the way', () => {
  it('is reported as failed with why (a full disk, a tar that fails), and the error goes on', async () => {
    const sent: unknown[] = []
    vi.stubEnv('ADMIN_TOKEN', 'x')
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return Response.json({}) }))
    try {
      const target = { kind: 'sandbox', name: 'p9m-a', owner: 'a@x.test' }
      await expect(reportFailure({ action: 'sandbox.copy.pack', target, detail: { copy: 'c1' } }, async () => { throw new Error('tar: write error: No space left on device') }))
        .rejects.toThrow('No space left')
      expect(await reportFailure({ action: 'sandbox.copy.unpack', target }, async () => 7)).toBe(7)
    } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs() }
    expect(sent).toEqual([{ action: 'sandbox.copy.pack', outcome: 'failed', target: { kind: 'sandbox', name: 'p9m-a', owner: 'a@x.test' }, detail: { copy: 'c1', why: 'tar: write error: No space left on device' } }])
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
