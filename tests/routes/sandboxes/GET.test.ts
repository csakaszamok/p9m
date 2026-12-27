import { describe, it, expect, vi } from 'vitest'

vi.stubEnv('ADMIN_TOKEN', 'admin-secret')

vi.mock('../../../services/sandbox', () => ({
  sandboxService: {
    listSandboxes: vi.fn().mockResolvedValue([
      { name: 'user1', status: 'running', port: 32001, template: 'dind-standard', container_id: 'abc' }
    ])
  }
}))

const { default: handler } = await import('../../../routes/sandboxes/GET')

describe('GET /sandboxes', () => {
  it('returns 200 with list for valid admin token', async () => {
    const req = new Request('http://localhost/sandboxes', {
      headers: { Authorization: 'Bearer admin-secret' }
    })
    const res = await handler(req)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body[0].name).toBe('user1')
  })

  it('wake_s: the mean of its last wakes (wakeTimes.ts), only once one was measured', async () => {
    const { recordWake, forgetWakeTimes } = await import('../../../services/wakeTimes')
    const list = async () => (await (await handler(new Request('http://localhost/sandboxes', { headers: { Authorization: 'Bearer admin-secret' } }))).json())[0]
    expect((await list()).wake_s).toBeUndefined()
    recordWake('user1', 'deep_sleep', 20000)
    expect((await list()).wake_s).toEqual({ deep_sleep: 20 })
    forgetWakeTimes('user1')
  })

  // disk.used stays the total (older clients read it); disk.parts says what it is made of
  it('disk: the total as used, and its parts', async () => {
    const { _resetDiskUsage } = await import('../../../services/diskUsage')
    const { measureOnce } = await import('../../../services/diskSampler')
    _resetDiskUsage()
    await measureOnce({ list: async () => [{ name: 'user1', status: 'running' }], measure: async () => ({ docker_data: 300, sandbox_root: 200 }), layers: async () => 50 })
    const res = await handler(new Request('http://localhost/sandboxes', { headers: { Authorization: 'Bearer admin-secret' } }))
    expect((await res.json())[0].disk).toMatchObject({ used: 550, parts: { docker_data: 300, sandbox_root: 200, containers: 50 }, over: false })
    _resetDiskUsage()
  })

  it('with other public ports its app addresses have them', async () => {
    const { sandboxService } = await import('../../../services/sandbox')
    const row = { name: 'user1', status: 'running', template: 't', container_id: 'abc', tunnel_urls: ['user1-web.lvh.me'] }
    const list = async () => {
      vi.mocked(sandboxService.listSandboxes).mockResolvedValueOnce([row] as never)
      return (await (await handler(new Request('http://localhost/sandboxes', { headers: { Authorization: 'Bearer admin-secret' } }))).json())[0].tunnel_urls
    }
    expect(await list()).toEqual(['user1-web.lvh.me'])
    vi.stubEnv('HTTP_PORT', '8080')
    try { expect(await list()).toEqual(['user1-web.lvh.me:8080']) } finally { vi.stubEnv('HTTP_PORT', undefined) }
  })

  it('returns 401 without token', async () => {
    const res = await handler(new Request('http://localhost/sandboxes'))
    expect(res.status).toBe(401)
  })
})
