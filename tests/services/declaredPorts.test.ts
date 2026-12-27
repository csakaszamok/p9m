import { describe, it, expect } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { validatePorts, readPorts, writePorts, frpcInclude, declaredContainers, type DeclaredPort } from '../../services/declaredPorts'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-dp-'))
const web: DeclaredPort = { port: 8080, name: 'web', type: 'http' }
const errorOf = (input: unknown) => {
  const v = validatePorts(input)
  return 'error' in v ? v.error : null
}

describe('validatePorts', () => {
  it('takes a valid list', () => {
    expect(validatePorts([web])).toEqual({ ports: [web] })
    expect(validatePorts([{ port: 5432, name: 'db', type: 'tcp', access: 'owner' }, { port: 3000, name: 'app-2', type: 'http', access: 'invited', allow: ['a@x.com', '@partner.org'] }]))
      .toEqual({ ports: [{ port: 5432, name: 'db', type: 'tcp', access: 'owner' }, { port: 3000, name: 'app-2', type: 'http', access: 'invited', allow: ['a@x.com', '@partner.org'] }] })
    expect(validatePorts([])).toEqual({ ports: [] })
  })
  it('refuses what is not a list of objects', () => {
    expect(errorOf({ port: 1 })).toMatch(/list/)
    expect(errorOf(['web'])).toMatch(/0/)
  })
  // frpc's own admin API (127.0.0.1:7400 in the machine) holds the tunnel's token: never an app
  it('refuses 7400, the tunnel client\'s own', () => {
    expect(errorOf([{ port: 7400, name: 'admin', type: 'http' }])).toMatch(/^port 0 \(admin\): 7400 is the machine's tunnel client's own/)
  })

  it.each([22, 65000, 65075, 65080, 65535, 0, 70000, 8080.5, '8080'])('refuses port %s, naming the entry', port => {
    expect(errorOf([{ ...web, port }])).toMatch(/web|0/)
  })
  it.each(['shell', 'docker', 'p9m-wake', 'claude-code', 'db-tcp', 'db-docker', 'Web', '-x', 'x-', '', 'a'.repeat(64)])('refuses the name %j', name => {
    expect(errorOf([{ ...web, name }])).not.toBeNull()
  })
  it('refuses a name or a port twice', () => {
    expect(errorOf([web, { ...web, port: 8081 }])).toMatch(/web/)
    expect(errorOf([web, { ...web, name: 'other' }])).toMatch(/8080/)
  })
  it('refuses more than 50 ports', () => {
    expect(errorOf(Array.from({ length: 51 }, (_, i) => ({ port: 1000 + i, name: `p${i}`, type: 'http' })))).toMatch(/50/)
  })
  it('takes an app that opens with a certificate', () => {
    expect(errorOf([{ ...web, access: 'certificate' }])).toBeNull()
  })
  it('refuses an unknown type or access, and allow without invited', () => {
    expect(errorOf([{ ...web, type: 'udp' }])).toMatch(/web/)
    expect(errorOf([{ ...web, access: 'everyone' }])).toMatch(/web/)
    expect(errorOf([{ ...web, allow: ['a@x.com'] }])).toMatch(/web/)
    expect(errorOf([{ ...web, access: 'invited', allow: ['not an address'] }])).toMatch(/web/)
  })
})

describe('frpcInclude', () => {
  it('writes an http and a tcp proxy per port, as frpc.tmpl does for a published port', () => {
    const text = frpcInclude('alice-shop', 'p9m.dev', [web])
    expect(text).toContain('name = "alice-shop-web"')
    expect(text).toContain('type = "http"')
    expect(text).toContain('customDomains = ["alice-shop-web.p9m.dev"]')
    expect(text).toContain('localIP = "127.0.0.1"')
    expect(text).toContain('localPort = 8080')
    expect(text).toContain('name = "alice-shop.tcp-8080"')
    expect(text).toContain('type = "tcp"')
    expect(text).toContain('remotePort = 8080')
  })
  it('is empty without ports', () => {
    expect(frpcInclude('alice-shop', 'p9m.dev', []).trim()).toBe('')
  })
})

describe('declaredContainers', () => {
  it('gives each port a container with the labels of a labelled app', () => {
    const [db] = declaredContainers([{ port: 5432, name: 'db', type: 'tcp', access: 'owner' }])
    expect(db.Labels).toMatchObject({ 'p9m.subdomain': 'db', 'p9m.access': 'owner', 'p9m.tcp': 'true', 'com.docker.compose.service': 'db' })
    expect(db.Ports).toEqual([{ IP: '0.0.0.0', PrivatePort: 5432, PublicPort: 5432, Type: 'tcp' }])
  })
  it('an http port has no p9m.tcp, no access label without access, and allow as p9m.allow', () => {
    const [w, i] = declaredContainers([web, { port: 3000, name: 'app', type: 'http', access: 'invited', allow: ['a@x.com', '@partner.org'] }])
    expect(w.Labels['p9m.tcp']).toBeUndefined()
    expect(w.Labels['p9m.access']).toBeUndefined()
    expect(i.Labels['p9m.allow']).toBe('a@x.com,@partner.org')
  })
})

describe('readPorts / writePorts', () => {
  it('round-trips, and writes the frpc include file', () => {
    const dir = tmp()
    writePorts('p9m-vm', [web], { dir, instance: 'vm', domain: 'lvh.me' })
    expect(readPorts('p9m-vm', dir)).toEqual([web])
    expect(fs.readFileSync(path.join(dir, 'ports', 'p9m.toml'), 'utf8')).toContain('customDomains = ["vm-web.lvh.me"]')
    expect(fs.readdirSync(dir).filter(f => f.includes('.tmp'))).toEqual([])
  })
  it('reads a missing or broken file as no ports', () => {
    const dir = tmp()
    expect(readPorts('p9m-vm', dir)).toEqual([])
    fs.writeFileSync(path.join(dir, 'ports.json'), '{')
    expect(readPorts('p9m-vm', dir)).toEqual([])
    fs.writeFileSync(path.join(dir, 'ports.json'), JSON.stringify([{ port: 22, name: 'shell', type: 'tcp' }]))
    expect(readPorts('p9m-vm', dir)).toEqual([])
  })
  // A rule a later release adds must not take every other port with it (a Save from the console would then wipe them)
  it('drops only the entries that are not valid now, and a repeated name or port after its first', () => {
    const dir = tmp()
    fs.writeFileSync(path.join(dir, 'ports.json'), JSON.stringify([web, { port: 7400, name: 'admin', type: 'http' }, { port: 9000, name: 'web', type: 'http' }, { port: 5432, name: 'db', type: 'tcp' }]))
    expect(readPorts('p9m-vm', dir)).toEqual([web, { port: 5432, name: 'db', type: 'tcp' }])
  })
})
