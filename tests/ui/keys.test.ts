import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { SETUP_LINE } from '../../services/keys/server'

const K = createRequire(import.meta.url)('../../ui/keys.js')
const view = (o = {}) => ({ available: 'yes', github: null, may: { set: true, remove: true }, ...o })
const HELD = { repos: ['alice/shop'], since: '2027-01-01T10:00:00Z', last_used: null }

describe('the Keys tab', () => {
  it('nothing there: the form asks for a token, and nothing can be removed', () => {
    const html = K.keysTab(view())
    expect(html).toContain('No token is here')
    expect(html).toMatch(/<input [^>]*name="token" type="password"[^>]* required>/)
    expect(html).not.toContain('data-keys-remove')
  })
  it('one there: its repositories and when; the token is asked for only to change it', () => {
    const html = K.keysTab(view({ github: HELD }))
    expect(html).toContain('<code>alice/shop</code>')
    expect(html).toContain('not used yet')
    expect(html).toContain('data-keys-remove')
    expect(html).not.toMatch(/name="token"[^>]* required>/)
  })
  it('an admin on another\'s sandbox: no form, only Remove', () => {
    const html = K.keysTab(view({ github: HELD, may: { set: false, remove: true } }))
    expect([html.includes('data-keys-form'), html.includes('data-keys-remove')]).toEqual([false, true])
  })
  it('what was typed and not saved is there again, as text', () => {
    const html = K.keysTab(view(), { draft: { token: 'a"b', repos: '</textarea><b>' }, error: '<i>no</i>' })
    expect(html).toContain('value="a&quot;b"')
    expect(html).not.toMatch(/<b>"|<i>no/)
    expect(html).toContain('&lt;/textarea&gt;')
  })
  it('not available: says why, no form', () => {
    for (const available of ['gateway', 'service']) {
      const html = K.keysTab(view({ available }))
      expect([html.includes('data-keys-form'), html.includes('class="warn"')]).toEqual([false, true])
    }
  })
  it('the line for git is the one keys.p9m itself tells', () => { expect(K.SETUP.split('\n')[0]).toBe(SETUP_LINE) })
})
it('the fields as the API takes them: addresses are taken for their repositories', () => {
  expect(K.githubBody({ token: '  ', repos: 'alice/shop\nhttps://github.com/alice/site.git, git@github.com:Alice/x\n\nalice/shop' })).toEqual({ repos: ['alice/shop', 'alice/site', 'Alice/x'] })
  expect(K.githubBody({ token: ' t ', repos: 'a/b' })).toEqual({ repos: ['a/b'], token: 't' })
})
