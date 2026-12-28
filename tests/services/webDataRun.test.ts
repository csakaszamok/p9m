import { afterEach, expect, it, vi } from 'vitest'

const gave: Array<{ roots: string[]; skip: string[] }> = []
vi.mock('../../services/webData', () => ({ giveWebItsFiles: vi.fn(o => { gave.push(o) }), copyCerts: vi.fn(), giveReaderItsFolders: vi.fn(), giveGatewayItsFolder: vi.fn() }))
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

it("the one-shot gives the web data/, but not what is another service's in it: the executor's, and p9m-login's", async () => {
  // As this release's docker-compose.yml starts it: without it the one-shot refuses (select.test.ts)
  vi.stubEnv('P9M_COMPOSE', '0.27'); vi.stubEnv('WEB_USER', '')
  if (process.getuid) vi.spyOn(process, 'getuid').mockReturnValue(0)
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never)
  await import('../../services/webDataRun')
  expect(exit.mock.calls).toEqual([[0]])
  expect(gave).toHaveLength(1)
  expect(gave[0].roots).toContain('/app/data')
  expect(gave[0].skip.filter(p => p.startsWith('/app/data/'))).toEqual(['/app/data/executor', '/app/data/login'])
})
