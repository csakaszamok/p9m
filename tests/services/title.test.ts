import { afterAll, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { TITLE_FILE, cleanTitle, titleFrom, titleIn } from '../../services/title'
import { writeTitleTo } from '../../services/titleWrite'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-title-'))
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); vi.unstubAllEnvs() })

describe('a title', () => {
  it('is one line in any language, tidied; empty is none', () => {
    expect(['  Webáruház,   teszt ', 'e\u0301', '<b>"x"</b>', '店 👩‍💻', '', '   '].map(cleanTitle)).toEqual(['Webáruház, teszt', 'é', '<b>"x"</b>', '店 👩‍💻', '', ''].map(title => ({ title })))
    expect([cleanTitle(undefined), cleanTitle(null)]).toEqual([{ title: '' }, { title: '' }])
  })
  it('has at most 60 characters, an accent or an emoji as one', () => {
    for (const c of ['a', 'é', '😀']) {
      expect(cleanTitle(c.repeat(60)), c).toEqual({ title: c.repeat(60) })
      expect(cleanTitle(c.repeat(61)), c).toEqual({ error: expect.stringMatching(/at most 60/) })
    }
    expect(cleanTitle('a'.repeat(5000))).toHaveProperty('error')
  })
  it.each(['a\nb', 'a\tb', 'a\u0000', 'a\u202eb', 'a\u2066b', 'a\u2028b', '\ud800', '\u200d', 5, {}, ['a']])('%j is none', v => {
    expect(cleanTitle(v)).toHaveProperty('error')
    expect(titleFrom(v)).toBe('')
  })
  it('of a folder or a backup is cut, never refused', () => {
    expect(titleFrom('x'.repeat(80))).toBe('x'.repeat(60))
    expect(titleFrom(`${'x'.repeat(59)} yy`)).toBe('x'.repeat(59))
  })
})

it('is kept in the sandbox\'s directory; a damaged file is none', () => {
  expect(titleIn(dir)).toBe('')
  writeTitleTo(dir, 'Shop')
  expect(titleIn(dir)).toBe('Shop')
  for (const text of ['', '{"title":', 'null', '{"title":5}', '{"title":"a\\u202eb"}']) { fs.writeFileSync(path.join(dir, TITLE_FILE), text); expect(titleIn(dir), text).toBe('') }
  writeTitleTo(dir, '')
  expect(fs.existsSync(path.join(dir, TITLE_FILE))).toBe(false)
})
