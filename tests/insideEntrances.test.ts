import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import yaml from 'js-yaml'

const read = (file: string) => yaml.load(fs.readFileSync(path.join(__dirname, '..', file), 'utf8')) as any
const inside = read('traefik/inside.yml')
const command = read('docker-compose.yml').services.traefik.command as string[]
const option = (name: string) => command.find(c => c.startsWith(`--entrypoints.${name}=`))?.split('=').slice(1).join('=')

describe("Traefik's entrances for the inside (traefik/inside.yml)", () => {
  it.each([['inside', 'web'], ['insidesecure', 'websecure']])('%s: every connection goes on to %s as it is', (own, outside) => {
    const routers = Object.values<any>(inside.tcp.routers).filter(r => r.entryPoints.includes(own))
    // On 443 with passthrough: Traefik would end the TLS here otherwise, and the client certificate with it. Without tls at
    // all it would come before the routers strict has there (services/consoleTls.ts)
    expect(routers).toEqual([{ rule: 'HostSNI(`*`)', entryPoints: [own], service: `p9m-${own}`, ...(own === 'insidesecure' ? { tls: { passthrough: true } } : {}) }])
    const { servers, serversTransport } = inside.tcp.services[routers[0].service].loadBalancer
    expect(servers).toEqual([{ address: `127.0.0.1${option(`${outside}.address`)}` }])
    expect(inside.tcp.serversTransports[serversTransport]).toEqual({ terminationDelay: -1, proxyProtocol: { version: 2 } })
  })
  it('there is no other way in: no HTTP route of its own', () => {
    expect(Object.keys(inside)).toEqual(['tcp'])
    expect(Object.keys(inside.tcp.routers)).toHaveLength(2)
  })
})
