import { describe, it, expect } from 'vitest'
import { parsePublicPaths, isPublicPath } from '../../../services/appAccess/publicPaths'

describe('p9m.public_paths: the label', () => {
  it('no label, or an empty one: no paths, not invalid', () => {
    for (const l of [undefined, '', '  ', ' , ']) expect(parsePublicPaths(l)).toEqual({ paths: [], invalid: false })
  })
  it('a comma-separated list, trimmed', () => {
    expect(parsePublicPaths('/manifest.webmanifest, /icon-*.png ,/sw.js')).toEqual({ paths: ['/manifest.webmanifest', '/icon-*.png', '/sw.js'], invalid: false })
    expect(parsePublicPaths('/assets/app.css')).toEqual({ paths: ['/assets/app.css'], invalid: false })
    // An exact file may start with a dot (Android's /.well-known/assetlinks.json); a star never after one
    expect(parsePublicPaths('/.well-known/assetlinks.json').invalid).toBe(false)
  })
  it('one bad pattern: the whole label is ignored', () => {
    const bad = ['/*', '/assets/*', '/*.json', '/.*', '/-*.png', '/a/.*', '/', 'icon.png', '/a/*/b.png', '/../x', '/./x', '/x/..', '/__p9m/auth', '/__p9m', '/a b', '/x%2e', '/a//b', '/a?b', '/a;b', '/a\\b', '/*/x']
    for (const p of bad) expect(parsePublicPaths(`/sw.js,${p}`), p).toEqual({ paths: [], invalid: true })
    expect(parsePublicPaths(Array.from({ length: 21 }, (_, i) => `/f${i}.png`).join(','))).toEqual({ paths: [], invalid: true })
    expect(parsePublicPaths(Array.from({ length: 20 }, (_, i) => `/f${i}.png`).join(',')).paths).toHaveLength(20)
  })
})

describe('p9m.public_paths: a request', () => {
  const patterns = ['/manifest.webmanifest', '/icon-*.png', '/sw.js']
  it('GET or HEAD, an exact match: public', () => {
    expect(isPublicPath('GET', '/manifest.webmanifest', patterns)).toBe(true)
    expect(isPublicPath('HEAD', '/icon-192.png', patterns)).toBe(true)
    expect(isPublicPath('GET', '/sw.js', patterns)).toBe(true)
  })
  it('anything odd: not public', () => {
    const cases: Array<[string | undefined, string]> = [
      ['POST', '/sw.js'], ['GET', '/icon-.png'], [undefined, '/sw.js'], ['get', '/sw.js'], ['OPTIONS', '/sw.js'],
      ['GET', '/icon-1.png?v=1'], ['GET', '/sw.js?'], ['GET', '/ICON-1.png'], ['GET', '//icon-1.png'], ['GET', '/icon-1.png;x'],
      ['GET', '/%2e%2e/sw.js'], ['GET', '/sw.js%2F'], ['GET', '/x/../sw.js'], ['GET', '/sw.js/..'], ['GET', '/./sw.js'],
      ['GET', '/icon-1/x.png'], ['GET', '/manifest.webmanifest/'], ['GET', ''], ['GET', '/'], ['GET', '/sw.js#x'],
      ['GET', '/sw.jsx'], ['GET', '/xsw.js'], ['GET', 'sw.js'], ['GET', '/sw.js\\'], ['GET', '/admin'],
    ]
    for (const [m, u] of cases) expect(isPublicPath(m, u, patterns), `${m} ${u}`).toBe(false)
  })
  it('no patterns: nothing is public', () => {
    expect(isPublicPath('GET', '/sw.js', [])).toBe(false)
  })
  it('a pattern given here that is not valid matches nothing', () => {
    expect(isPublicPath('GET', '/x/../sw.js', ['/x/../sw.js'])).toBe(false)
  })
})
