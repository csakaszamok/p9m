import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'

const P = createRequire(import.meta.url)('../../ui/panel.js')

// An element that matches one of these selectors
const el = (...is: string[]) => ({ matches: (list: string) => list.split(', ').some(s => is.includes(s)) })
const page = [el(), el(), {}] // body, html, then document and window: not elements

describe("a click beside a sandbox's details", () => {
  it('closes them on nothing in particular', () => {
    expect(P.clicksAway(page)).toBe(true)
  })
  it.each(['a', 'button', 'input', 'select', 'label', 'dialog', 'tr[data-name]', '[role="menu"]', '[data-drawer]'])('not on or in %s', s => {
    expect(P.clicksAway([el(s), ...page])).toBe(false)
    expect(P.clicksAway([el(), el(s), ...page])).toBe(false)
  })
})

describe('something typed in the details', () => {
  const field = (value: string, defaultValue = '', type = 'text') => ({ value, defaultValue, type })
  it('a field that no longer holds what it was shown with', () => {
    expect(P.hasTyped([])).toBe(false)
    expect(P.hasTyped([field('8080', '8080'), field('')])).toBe(false)
    expect(P.hasTyped([field('8080', '8080'), field('/srv/da')])).toBe(true)
    expect(P.hasTyped([field('', '8080')])).toBe(true)
  })
  it('not a checkbox, a picked file or a hidden field', () => {
    for (const type of ['checkbox', 'radio', 'file', 'hidden']) expect(P.hasTyped([field('x', '', type)])).toBe(false)
  })
})
