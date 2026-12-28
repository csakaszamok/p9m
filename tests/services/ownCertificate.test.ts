import { beforeEach, describe, expect, it, vi } from 'vitest'

let ca: string | null = 'A'
vi.mock('../../services/consoleTls', () => ({ strictCa: () => ca }))
const { ownCertificate, _resetOwnCertificate } = await import('../../services/ownCertificate')
const { setLoginForTests } = await import('../../services/login/index')

const HOUR = 3600_000
describe("the certificate of Purgatorium's own requests", () => {
  let made = 0, answer: (now: number) => unknown
  beforeEach(() => {
    _resetOwnCertificate(); ca = 'A'; made = 0
    answer = () => ({ cert: `C${made}`, key: `K${made}`, expires_at: new Date(24 * HOUR).toISOString() })
    setLoginForTests({ call: async () => { made++; return answer(made) } } as never)
  })
  it('is made once, however many ask at a time, and anew an hour before it ends or for another CA', async () => {
    expect(await Promise.all([ownCertificate(0), ownCertificate(0)])).toEqual([{ cert: 'C1', key: 'K1' }, { cert: 'C1', key: 'K1' }])
    expect((await ownCertificate(22 * HOUR)).cert).toBe('C1')
    expect((await ownCertificate(23 * HOUR)).cert).toBe('C2')
    ca = 'B'
    expect((await ownCertificate(0)).cert).toBe('C3')
  })
  it('one that could not be made is asked for again; the one held goes on without the login service', async () => {
    const good = answer
    answer = () => { throw new Error('down') }
    await expect(ownCertificate(0)).rejects.toThrow('down')
    answer = () => null
    await expect(ownCertificate(0)).rejects.toThrow('are lost')
    answer = good
    expect((await ownCertificate(0)).cert).toBe('C3')
    answer = () => { throw new Error('down') }
    expect((await ownCertificate(HOUR)).cert).toBe('C3')
  })
})
