import { describe, it, expect, vi } from 'vitest'
import { readNote, signNote } from '../../services/noteCookie'
import { signValue } from '../../services/session'

describe('the note cookie', () => {
  it('comes back as it was made; changed, cut or made up: null', () => {
    const v = signNote({ note: 'Saved é', refused: false })
    expect(readNote(v)).toEqual({ note: 'Saved é', refused: false })
    const [data, mac] = v.split('.')
    for (const bad of [undefined, '', '.', data, `${data}.`, `.${mac}`, `${data}.${mac.slice(1)}`, `${data}x.${mac}`, `${signNote({ a: 1 }).split('.')[0]}.${mac}`]) expect(readNote(bad), bad).toBeNull()
  })
  it('has a key of its own, new at each start: neither SESSION_SECRET nor the one before makes a note', async () => {
    vi.stubEnv('SESSION_SECRET', 's')
    expect(readNote(signValue({ note: 'x' }))).toBeNull()
    const before = signNote({ note: 'x' })
    vi.resetModules()
    expect((await import('../../services/noteCookie')).readNote(before)).toBeNull()
  })
})
