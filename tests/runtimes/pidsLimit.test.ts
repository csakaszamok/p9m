import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import yaml from 'js-yaml'

// A fork bomb in one sandbox must not use up the host's process table (every sandbox and Purgatorium stop):
// each runtime's sandbox container has a process limit, enough for its dockerd, its apps and a build
describe('the sandbox container has a process limit', () => {
  const limitOf = (runtime: string) => (yaml.load(fs.readFileSync(path.join(__dirname, '..', '..', 'runtimes', `${runtime}.yaml`), 'utf8')) as {
    docker_compose: { services: { sandbox: { pids_limit?: number } } }
  }).docker_compose.services.sandbox.pids_limit
  // gVisor's kernel dies when it reaches the limit, and spends about two host tasks on each guest process
  it('gvisor', () => expect(limitOf('gvisor')).toBe(16384))
  for (const runtime of ['kata', 'qemu', 'sysbox', 'sysbox-vm']) {
    it(runtime, () => {
      const limit = limitOf(runtime)
      expect(limit).toBeGreaterThanOrEqual(2048)
      expect(limit).toBeLessThanOrEqual(8192)
    })
  }
})
