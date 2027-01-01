import { describe, it, expect } from 'vitest'
import { extrasForNew, extrasOf } from '../../services/extras'
// @ts-expect-error a plain .mjs script
import { extrasForCopy, extrasIn } from '../../scripts/clone-sandbox.mjs'

const HTTPS = { HOST_DOMAIN: 'p9m.test', APPS_DOMAIN: 'apps.test', PUBLIC_URL: 'https://p9m.test' } as unknown as NodeJS.ProcessEnv
const OF = { portainer_admin_password_hash: '$2b$10$hash', portainer_password: 'Lndr!abc', portainer_url: 'http://shop-portainer.old.test' }

// The script cannot load the TS: its own must give what the restore's gives
describe.each([['a restore', extrasForNew], ['a copy', extrasForCopy as typeof extrasForNew]])("what a template generated, in %s", (_what, forNew) => {
  it("the passwords as they were, since the data has them; the sandbox's own addresses as the new one's", () => {
    expect(forNew(OF, 'shop', 'new', HTTPS)).toEqual({ ...OF, portainer_url: 'https://new-portainer.apps.test' })
  })
  it('the path of an address stays; a port does not: it was the other server\'s', () => {
    expect(forNew({ a: 'https://shop-web.old.test:8443/x?y=1#z', b: 'https://shop.old.test/' }, 'shop', 'new', HTTPS))
      .toEqual({ a: 'https://new-web.apps.test/x?y=1#z', b: 'https://new.apps.test/' })
  })
  it('anything else stays, also what only begins like it', () => {
    const other = { docs: 'https://example.org/shop-web', near: 'https://shopping.old.test', text: 'shop-web.old.test', word: 'shop-', inside: 'see http://shop-web.old.test', none: '' }
    expect(forNew(other, 'shop', 'new', HTTPS)).toEqual(other)
  })
  it('under its old name on the same server nothing changes', () => {
    const here = { ...OF, portainer_url: 'https://shop-portainer.apps.test' }
    expect(forNew(here, 'shop', 'shop', HTTPS)).toEqual(here)
  })
})

describe.each([['a restore', extrasOf], ['a copy', extrasIn as typeof extrasOf]])('extras.json read for %s', (_what, read) => {
  it('strings by name, or null: never half of it, never an error with what is in it', () => {
    expect(read('{"p":"x"}')).toEqual({ p: 'x' })
    expect(read('{}')).toEqual({})
    for (const t of [null, '', '{"p":"s3cret', '[]', 'null', '"x"', '{"p":1}', '{"p":{"q":"x"}}']) expect(read(t), String(t)).toBeNull()
  })
})
