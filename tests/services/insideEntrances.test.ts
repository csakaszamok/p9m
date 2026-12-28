import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import yaml from 'js-yaml'
import { INSIDE_YAML, syncInside } from '../../services/insideEntrances'

const inside = yaml.load(INSIDE_YAML) as any
const command = (yaml.load(fs.readFileSync(path.join(__dirname, '../../docker-compose.yml'), 'utf8')) as any).services.traefik.command as string[]
const option = (name: string) => command.find(c => c.startsWith(`--entrypoints.${name}=`))?.split('=').slice(1).join('=')

describe('the entrances for the inside', () => {
  it.each([['inside', 'web'], ['insidesecure', 'websecure']])('%s: every connection goes on to %s as it is', (own, outside) => {
    const routers = Object.values<any>(inside.tcp.routers).filter(r => r.entryPoints.includes(own))
    // No tls: Traefik would end the TLS here, and the client certificate with it
    expect(routers).toEqual([{ rule: 'HostSNI(`*`)', entryPoints: [own], service: `p9m-${own}` }])
    const { servers, serversTransport } = inside.tcp.services[routers[0].service].loadBalancer
    expect(servers).toEqual([{ address: `127.0.0.1${option(`${outside}.address`)}` }])
    expect(inside.tcp.serversTransports[serversTransport]).toEqual({ terminationDelay: -1, proxyProtocol: { version: 2 } })
  })
  it('there is no other way in: no HTTP route of its own', () => {
    expect(Object.keys(inside)).toEqual(['tcp'])
    expect(Object.keys(inside.tcp.routers)).toHaveLength(2)
  })
  it('its file: written once, and again only when it is another', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inside-')), file = path.join(dir, 'inside.yml')
    syncInside(dir)
    expect(fs.readFileSync(file, 'utf8')).toBe(INSIDE_YAML)
    fs.utimesSync(file, 1, 1); syncInside(dir)
    expect(fs.statSync(file).mtimeMs).toBe(1000)
    fs.writeFileSync(file, 'tcp: {}\n'); syncInside(dir)
    expect(fs.readFileSync(file, 'utf8')).toBe(INSIDE_YAML)
    expect(fs.readdirSync(dir)).toEqual(['inside.yml'])
  })
})
