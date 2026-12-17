import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import { requestPath } from '../../services/requestPath'
import { scopedTokenAllows, userSessionAllows } from '../../services/principal'

// The router picks the route from the request's raw target, the routes read it with new URL(), and what limited tokens
// and users' sessions may call is checked on the latter: a target the two read differently would pass as another route
describe('requestPath', () => {
  it('the path, without the query', () => {
    for (const [raw, p] of [['/', '/'], ['/sandboxes/p9m-a?x=1#y', '/sandboxes/p9m-a'], ['/a//b/', '/a//b/'], ['/a/%20%C5%91+b@c:d;e=f,g~h', '/a/%20%C5%91+b@c:d;e=f,g~h'], ['/sandboxes/%5Bx%5D', '/sandboxes/%5Bx%5D']]) {
      expect(requestPath(raw), raw).toBe(p)
    }
  })
  it('null for a target the router and the routes read differently', () => {
    for (const raw of ['/sandboxes/p9m-a#/ssh-key', '/sandboxes/p9m-a#/files?path=/root', '/sandboxes/p9m-a\\start#/ssh-key', '/sandboxes/p9m-a\\registry\\a\\b#',
      '/sandboxes/p9m-a/x/%2e%2e/start', '/sandboxes/p9m-a/../b', '/sandboxes/./p9m-a', '//host/sandboxes', 'http://host/sandboxes', '*', '']) {
      expect(requestPath(raw), raw).toBeNull()
    }
  })
  it('without it, the lists pass these as something else', () => {
    const seen = (raw: string) => new URL(raw, 'http://localhost').pathname
    expect(userSessionAllows('GET', seen('/sandboxes/p9m-a#/ssh-key'))).toBe(true)
    expect(scopedTokenAllows('DELETE', seen('/sandboxes/p9m-a\\registry\\a\\b#'))).toBe(true)
  })
  it('the server takes its path from it, before any route', () => {
    const src = fs.readFileSync('server.ts', 'utf8')
    const handle = src.slice(src.indexOf('async function handle('))
    expect(handle.slice(0, handle.indexOf('internalOnly('))).toContain('requestPath(req.url')
    expect(handle).not.toMatch(/split\("\?"\)/)
  })
})
