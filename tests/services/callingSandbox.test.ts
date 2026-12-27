import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const dirs = vi.hoisted(() => ({ there: new Set<string>() }))
vi.mock('../../services/sandboxPaths', () => ({ sandboxDir: (n: string) => dirs.there.has(n) ? `/s/${n}` : null }))
import { callingSandbox, type Names } from '../../services/callingSandbox'

const names = (reverse: Record<string, string[]>, forward: Record<string, string[]>) => {
  const of = (from: Record<string, string[]>) => vi.fn(async (k: string) => { if (!from[k]) throw new Error('ENOTFOUND'); return from[k] })
  return { reverse: of(reverse), resolve4: of(forward) } satisfies Names
}
describe('callingSandbox', () => {
  beforeEach(() => { dirs.there = new Set(['p9m-shop']) })
  afterEach(() => { vi.restoreAllMocks() })
  const good = () => names({ '172.18.0.9': ['p9m-shop-socat.traefik-net'] }, { 'p9m-shop-socat.traefik-net': ['172.18.0.9'] })

  it("the address of a sandbox's socat: that sandbox", async () => { expect(await callingSandbox('172.18.0.9', good())).toBe('p9m-shop') })
  it('none for an address without a name, another container, a sandbox that is not there, and no address', async () => {
    const d = good()
    expect(await callingSandbox('172.18.0.1', d)).toBeNull()
    expect(await callingSandbox(null, d)).toBeNull()
    for (const n of ['traefik.traefik-net', 'p9m-gone-socat.traefik-net', 'p9m-shop-frps.traefik-net', 'p9m-shop-socat.evil.example', 'x.p9m-shop-socat.traefik-net'])
      expect(await callingSandbox('172.18.0.9', names({ '172.18.0.9': [n] }, { [n]: ['172.18.0.9'], 'p9m-gone-socat.traefik-net': ['172.18.0.9'] })), n).toBeNull()
  })
  it('a public address is not asked about, and a name that leads elsewhere counts for nothing', async () => {
    const d = names({ '203.0.113.5': ['p9m-shop-socat.traefik-net'] }, { 'p9m-shop-socat.traefik-net': ['203.0.113.5'] })
    expect(await callingSandbox('203.0.113.5', d)).toBeNull()
    expect(d.reverse).not.toHaveBeenCalled()
    expect(await callingSandbox('172.18.0.9', names({ '172.18.0.9': ['p9m-shop-socat.traefik-net'] }, { 'p9m-shop-socat.traefik-net': ['172.18.0.7'] }))).toBeNull()
  })
})
