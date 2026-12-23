import { expect, it, vi } from 'vitest'
import { inProcessOps } from '../../../services/executor/inProcess'

const made = { name: 'p9m-a', client_key: 'a key', client_cert: 'a certificate', registry_password: 'a password', ssh_private_key: 'an SSH key' }
vi.mock('../../../services/executor/sandboxOps', () => ({ sandboxOps: { createSandbox: async () => made } }))
vi.mock('../../../services/executor/proof', () => ({ proofs: () => ({ keys: () => [] }) }))

it("a create for a restore, which needs no proof, answers with none of the sandbox's keys; any other does", async () => {
  const create = (more: object) => inProcessOps['sandbox.create']({ sub: 'ann@x.test' } as never, { owner: 'ann@x.test', ...more } as never)
  expect(await create({})).toEqual(made)
  expect(await create({ restoreJob: 'job' })).toEqual({ name: 'p9m-a', client_key: '', client_cert: 'a certificate', registry_password: '' })
})
