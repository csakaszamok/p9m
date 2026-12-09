import { describe, it, expect } from 'vitest'
// @ts-expect-error a plain .mjs script
import { unpackScript, packArgs, secretsInDockerData, imageProblem } from '../../scripts/clone-sandbox.mjs'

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
  it('keeps a sparse file sparse, and leaves the secrets out where the runtime keeps them', () => {
    const qemu = 'services:\n  sandbox:\n    labels:\n      p9m.runtime: qemu\n'
    const kata = 'services:\n  sandbox:\n    labels:\n      p9m.runtime: kata\n'
    expect(secretsInDockerData(qemu)).toBe('./claude_secrets')
    expect(secretsInDockerData(kata)).toBe('./volumes/claude_secrets')
    const args: string[] = packArgs('p9m-a_docker_data', ['./claude_secrets'])
    expect(args).toContain('--sparse')
    expect(args).toContain('--exclude=./claude_secrets')
  })

  it("a copy of a qemu sandbox is refused by a server whose image for it differs, with the existing message", () => {
    expect(imageProblem('foxglove-qemu:1', 'foxglove-dind:1')).toBe('the copy is of image foxglove-qemu:1, this server makes foxglove-dind:1: bring both servers to the same Purgatorium version')
    expect(imageProblem('foxglove-qemu:1', 'foxglove-qemu:1')).toBeNull()
  })
})
