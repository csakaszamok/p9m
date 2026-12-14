import { describe, it, expect } from 'vitest'
import { volumeExcludes } from '../../services/project'

// What an archive leaves out of a sandbox's volume (tar --exclude, relative to the volume)
describe('volumeExcludes', () => {
  it('the secrets in docker_data', () => {
    expect(volumeExcludes('p9m-shop_docker_data')).toEqual(['./claude_secrets', './volumes/claude_secrets'])
  })
  // Their contents only: the folders stay (journald keeps a journal only in a /var/log/journal that is there)
  it("a VM disk's apt cache, /var/tmp and journal", () => {
    expect(volumeExcludes('p9m-vm_sandbox_var')).toEqual(['./cache/apt/*', './tmp/*', './log/journal/*'])
  })
  it('nothing from the other volumes', () => {
    expect(volumeExcludes('p9m-vm_sandbox_opt')).toEqual([])
    expect(volumeExcludes('p9m-vm_sandbox_etc')).toEqual([])
  })
})
