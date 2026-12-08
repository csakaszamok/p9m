import { describe, it, expect } from 'vitest'
import asset from '../../routes/assets/[file]/GET'

describe('/assets/p9m-ssh.ps1, the SSH proxy for Windows', () => {
  it('is served as plain text, in ASCII (Windows PowerShell reads a file without a BOM in the system code page)', async () => {
    const res = await asset(new Request('http://p9m.lvh.me/assets/p9m-ssh.ps1'))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/plain')
    expect(await res.text()).toMatch(/^[\t\r\n -~]+$/)
  })
})
