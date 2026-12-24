import { describe, expect, it } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { swaggerPage } from '../../services/ui/swaggerPage'
import asset from '../../routes/assets/[file]/GET'

/** /swagger runs on Purgatorium's own address: whatever code it loads can act as the signed-in user */
describe('the API page (/swagger)', () => {
  const { headers, body } = swaggerPage()
  const csp = Object.fromEntries(headers['Content-Security-Policy'].split('; ').map(d => [d.split(' ')[0], d.split(' ').slice(1).join(' ')]))

  it('loads files from our own address only, and has no script or style of its own in the page', async () => {
    const loaded = [...body.matchAll(/(?:src|href)="([^"]*)"/g)].map(m => m[1])
    expect(loaded).toEqual(['/assets/swagger-ui.css', '/assets/swagger-ui-bundle.js', '/assets/swagger.js'])
    expect(body).not.toMatch(/<script(?![^>]*\ssrc=)|<style|style=|https?:\/\//i)
    for (const f of loaded) {
      const res = await asset(new Request(`http://p9m.lvh.me${f}`))
      expect([f, res.status, res.headers.get('content-type')]).toEqual([f, 200, f.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8'])
    }
  })

  it('the browser is told to load and ask nothing elsewhere', () => {
    expect(csp).toEqual({
      'default-src': "'none'", 'script-src': "'self'", 'style-src': "'self'", 'img-src': "'self' data: blob:", 'connect-src': "'self'",
      'base-uri': "'none'", 'form-action': "'none'", 'frame-ancestors': "'none'",
    })
  })

  // Other bytes: another version (then change it here and in ui/swagger-ui.LICENSE.txt), or a file somebody changed
  it('the files are those of swagger-ui-dist 5.36.0', () => {
    const sum = (f: string) => crypto.createHash('sha256').update(fs.readFileSync(`ui/${f}`)).digest('hex')
    expect(sum('swagger-ui-bundle.js')).toBe('b164c5a22535e40dae08c00271674a67e437ec195098c55fcedf8ffac7ac3c88')
    expect(sum('swagger-ui.css')).toBe('7eb9f5a125e4bc9b3f0b71869b66d1a3d7c501f972f53d44ef91c2ae6c5bda5e')
    expect(fs.readFileSync('ui/swagger-ui.LICENSE.txt', 'utf8')).toContain('swagger-ui-dist 5.36.0')
  })

  it('a token typed in is not kept in the browser, and one an earlier release kept goes', () => {
    const removed: string[] = []
    let given: Record<string, unknown> = {}
    new Function('SwaggerUIBundle', 'localStorage', fs.readFileSync('ui/swagger.js', 'utf8'))((o: Record<string, unknown>) => { given = o }, { removeItem: (k: string) => removed.push(k) })
    expect(removed).toEqual(['authorized'])
    expect(given.persistAuthorization ?? false).toBe(false)
    // Its badge would send this server's address to validator.swagger.io
    expect(given).toMatchObject({ url: '/swagger.json', validatorUrl: null })
  })

  it('server.ts answers with this page', () => {
    const server = fs.readFileSync('server.ts', 'utf8')
    expect(server).toContain('swaggerPage()')
    expect(server).not.toContain('unpkg.com')
  })
})
