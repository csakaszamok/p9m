import { describe, it, expect, vi, beforeEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubimg-'))
const file = path.join(dir, 'img.png')
fs.writeFileSync(file, 'png')
vi.mock('../../../services/hub/images', () => ({ refreshImages: vi.fn(async () => {}), imageOf: vi.fn(() => ({ file, type: 'image/png', version: 1 })) }))

import { handleHub } from '../../../services/hub/router'
import { createHubSession } from '../../../services/hub/session'
import type { HubEntry } from '../../../services/hub/list'

beforeEach(() => {
  Object.assign(process.env, { HUB_ENABLED: 'true', HOST_DOMAIN: 'example.com', PUBLIC_URL: 'https://p9m.example.com', SESSION_SECRET: 's', OIDC_ALLOWED_EMAILS: 'anna@example.com', HUB_ALLOWED_DOMAINS: 'example.com' })
})
const inv = { id: 'shop-inv.example.com', url: 'https://shop-inv.example.com', title: 'Invited', description: '', service: 'web', port: 80, image: null, access: 'invited', allow: ['peter@example.com'], owner: 'anna@example.com' } as unknown as HubEntry
const get = (sub: string) => handleHub(new Request('https://hub.example.com/api/hub/apps/shop-inv.example.com/image', { headers: { cookie: `__Host-p9m_hub=${createHubSession(sub, null)}` } }), { entries: async () => [inv] })

describe('the Hub: an invited app\'s card image', () => {
  it('served to someone it is for, not to anyone else', async () => {
    expect((await get('peter@example.com')).status).toBe(200)
    expect((await get('zoe@example.com')).status).toBe(404)
  })
})
