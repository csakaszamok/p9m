import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { BOX_KEY, newBox, sealTo } from '../../../services/gateway/box'

const flipped = (text: string, at: number) => text.slice(0, at) + (text[at] === 'A' ? 'B' : 'A') + text.slice(at + 1)

describe('a text for p9m-gateway alone', () => {
  it('opens with its own key, about the same sandbox, and is another text each time', () => {
    const box = newBox(), text = JSON.stringify({ key: 'árvíztűrő\n' })
    expect(box.to).toMatch(BOX_KEY)
    const sealed = sealTo(box.to, 'p9m-a', text)
    expect(box.open(sealed, 'p9m-a')).toBe(text)
    expect(sealed).toMatch(/^[\w-]+\.[\w-]+$/)
    expect(sealTo(box.to, 'p9m-a', text)).not.toBe(sealed)
    expect(box.open(sealTo(box.to, 'p9m-a', ''), 'p9m-a')).toBe('')
  })
  it('does not open for another gateway, about another sandbox, changed or cut short', () => {
    const box = newBox(), sealed = sealTo(box.to, 'p9m-a', 'the keys'), dot = sealed.indexOf('.')
    expect(() => newBox().open(sealed, 'p9m-a')).toThrow()
    expect(() => box.open(sealed, 'p9m-b')).toThrow()
    // Its key's last bytes, the IV, the text, the tag
    for (const at of [dot - 5, dot + 1, dot + 20, sealed.length - 5]) expect(() => box.open(flipped(sealed, at), 'p9m-a'), String(at)).toThrow()
    for (const bad of ['', '.', 'x.y', sealed.slice(0, dot), sealed.slice(0, dot + 30), sealed.slice(0, -4), sealed.slice(dot)]) expect(() => box.open(bad, 'p9m-a'), bad).toThrow()
  })
  it('is sealed to an X25519 key only', () => {
    const ed = (generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64url')
    expect(ed).toMatch(BOX_KEY)
    for (const bad of [ed, '', 'x', 'A'.repeat(59)]) expect(() => sealTo(bad, 'p9m-a', 'the keys'), bad).toThrow()
  })
})
