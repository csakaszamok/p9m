import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import yaml from 'js-yaml'
import { checkCreate, checkTraefikJoin, Refused, type Host } from '../../../services/dockerFilter/p9mRules'
import { ALIAS_RULE, isStackName, JOIN_RULE, LABEL_RULE, OWN_HOST_RULE, STACK_NAME_RULE, STACK_SERVICES } from '../../../services/dockerFilter/sandboxLabels'
import { fakeHost, SANDBOX } from '../../helpers/filterHost'
import { createBodies, type CreateBody } from '../../helpers/composeBodies'
import { newCompose } from '../../helpers/sandboxCompose'
import { helperCommand } from '../../../services/helperCommands'

const host = fakeHost()
async function refusal(run: Promise<unknown>): Promise<string> {
  try { await run } catch (err) { if (err instanceof Refused) return `${err.rule}: ${err.field}`; throw err }
  return 'passed'
}
const changed = (service: string, change: (b: CreateBody) => void, o: Parameters<typeof newCompose>[2] = {}, name = SANDBOX): CreateBody => {
  const body = createBodies(newCompose('kata', name, o), name)[service]
  change(body)
  return body
}
const says = (service: string, change: (b: CreateBody) => void, on: Host = host) => refusal(checkCreate(changed(service, change), on))

describe("a sandbox's Traefik and Sablier labels", () => {
  const ROUTER = `traefik.http.routers.frps-${SANDBOX}`
  const label = (key: string, value: string) => (b: CreateBody) => { b.Labels[key] = value }
  const rule = (raw: string, domain: string) => label(`${ROUTER}.rule`, `HostRegexp(\`^${raw}-[a-z0-9-]+[.]${domain}$\`)`)

  it("the runtimes' own reach Docker as they came", async () => {
    const body = changed('socat', () => {})
    expect(Object.keys(body.Labels).filter(k => k.startsWith('traefik.'))).toHaveLength(12)
    expect((await checkCreate(body, host)).Labels).toEqual(body.Labels)
  })
  it.each<[string, string, (b: CreateBody) => void, string]>([
    ["Purgatorium's own address as the rule", 'socat', label(`${ROUTER}.rule`, 'Host(`console.example.com`)'), `${ROUTER}.rule`],
    ["another sandbox's addresses", 'socat', rule('Y', 'apps.example.com'), `${ROUTER}.rule`],
    ['a domain that is a pattern', 'socat', rule('X', '.*'), `${ROUTER}.rule`],
    ['more after the rule', 'socat', b => { b.Labels[`${ROUTER}.rule`] += ' || PathPrefix(`/`)' }, `${ROUTER}.rule`],
    ['one more router', 'socat', label('traefik.http.routers.x.rule', 'Host(`console.example.com`)'), 'traefik.http.routers.x.rule'],
    ['a TCP router', 'socat', label('traefik.tcp.routers.x.rule', 'HostSNI(`*`)'), 'traefik.tcp.routers.x.rule'],
    ['a priority', 'socat', label(`${ROUTER}.priority`, '99999'), `${ROUTER}.priority`],
    ['the same in capitals, which Traefik reads too', 'socat', label('TRAEFIK.http.routers.x.rule', 'x'), 'TRAEFIK.http.routers.x.rule'],
    ['no access check', 'socat', label(`${ROUTER}.middlewares`, `sablier-${SANDBOX}`), `${ROUTER}.middlewares`],
    ['the access check left out', 'socat', b => { delete b.Labels[`${ROUTER}.middlewares`] }, `${ROUTER}.middlewares`],
    ["another sandbox's access check", 'socat', label(`${ROUTER}.middlewares`, `access-p9m-Y@http,sablier-${SANDBOX}`), `${ROUTER}.middlewares`],
    ['another server behind it', 'socat', label(`traefik.http.services.frps-${SANDBOX}.loadbalancer.server.url`, 'http://p9m-login:3000'), `traefik.http.services.frps-${SANDBOX}.loadbalancer.server.url`],
    ["another sandbox's Sablier group in the middleware", 'socat', label(`traefik.http.middlewares.sablier-${SANDBOX}.plugin.sablier.group`, 'p9m-Y'), `traefik.http.middlewares.sablier-${SANDBOX}.plugin.sablier.group`],
    ['a session that is no duration', 'socat', label(`traefik.http.middlewares.sablier-${SANDBOX}.plugin.sablier.sessionDuration`, 'x'), `traefik.http.middlewares.sablier-${SANDBOX}.plugin.sablier.sessionDuration`],
    ['a name on the waiting page that is markup', 'socat', label(`traefik.http.middlewares.sablier-${SANDBOX}.plugin.sablier.dynamic.displayName`, '<b>'), `traefik.http.middlewares.sablier-${SANDBOX}.plugin.sablier.dynamic.displayName`],
    ["the router's labels on the sandbox itself", 'sandbox', label('traefik.enable', 'true'), 'traefik.enable'],
    ["another's Sablier group", 'sandbox', label('sablier.group', 'p9m-Y'), 'sablier.group'],
    ['a Sablier label no runtime has', 'frps', label('sablier.url', 'x'), 'sablier.url'],
    ["the gateway's Sablier group", 'egress', label('sablier.group', 'p9m-Y'), 'sablier.group'],
    ['a router on the gateway', 'egress', label('traefik.enable', 'true'), 'traefik.enable'],
  ])('refused: %s', async (_, service, change, key) => {
    expect(await refusal(checkCreate(changed(service, change, { gateway: true }), host))).toBe(`${LABEL_RULE}: Labels.${key}`)
  })
  it('a helper has none', async () => {
    const { entrypoint, cmd } = helperCommand('nudge')
    const helper = (more: Record<string, string>) => ({ Image: 'ghcr.io/csakaszamok/alpine:3.22', Labels: { 'p9m.helper': 'nudge', ...more }, Entrypoint: entrypoint, Cmd: cmd, HostConfig: {} })
    expect(await refusal(checkCreate(helper({}), host))).toBe('passed')
    for (const key of ['traefik.enable', 'sablier.enable']) expect(await refusal(checkCreate(helper({ [key]: 'true' }), host))).toBe(`${LABEL_RULE}: Labels.${key}`)
  })
  it("a rule that matches one of Purgatorium's own addresses, whatever the domain; another domain passes", async () => {
    const own = fakeHost({ ownHosts: ['X-admin.example.com'] })
    expect(await says('socat', rule('X', 'example.com'), own)).toBe(`${OWN_HOST_RULE}: Labels.${ROUTER}.rule`)
    // The rule's dots are any character to Traefik
    expect(await says('socat', rule('X', 'example.com'), fakeHost({ ownHosts: ['x-admin.example-com'] }))).toBe(`${OWN_HOST_RULE}: Labels.${ROUTER}.rule`)
    expect(await says('socat', rule('X', 'former.example.org'), own)).toBe('passed')
  })
  it('a name YAML reads as something else: a number, a date, nothing', async () => {
    for (const raw of ['1e3', '0x10', '2026-12-22', 'null', 'true', '007', 'a_b-c']) {
      const name = `p9m-${raw}`
      const on = fakeHost({ isSandboxProject: async p => p === name, network: async n => ({ id: 'n', name: n, labels: { 'com.docker.compose.project': name } }), volume: async () => ({ labels: { 'com.docker.compose.project': name } }) })
      for (const body of Object.values(createBodies(newCompose('sysbox', name), name))) expect(await refusal(checkCreate(body, on)), raw).toBe('passed')
    }
  })
})

describe("a sandbox's names on traefik-net", () => {
  const at = 'NetworkingConfig.EndpointsConfig.traefik-net'
  const on = (change: (e: Record<string, unknown>) => void) => (b: CreateBody) => { change(b.NetworkingConfig.EndpointsConfig['traefik-net']) }
  const alias = (...names: string[]) => on(e => { e.Aliases = names })

  it("its frps as the runtimes name it; Docker gets the names and nothing else", async () => {
    const kept = await checkCreate(changed('frps', () => {}), host)
    expect((kept.NetworkingConfig as CreateBody['NetworkingConfig']).EndpointsConfig['traefik-net']).toEqual({ Aliases: [`${SANDBOX}-frps`, 'frps', SANDBOX] })
  })
  it.each<[string, string, (b: CreateBody) => void, string]>([
    ["the registry cache's name", 'frps', alias('p9m-registry-cache'), `${ALIAS_RULE}: ${at}.Aliases`],
    ["the web's name", 'socat', alias(`${SANDBOX}-socat`, 'p9m'), `${ALIAS_RULE}: ${at}.Aliases`],
    ["the sandbox's name on socat", 'socat', alias(SANDBOX), `${ALIAS_RULE}: ${at}.Aliases`],
    ["another sandbox's name", 'frps', alias('p9m-Y'), `${ALIAS_RULE}: ${at}.Aliases`],
    ['an alias that is no text', 'frps', on(e => { e.Aliases = [[SANDBOX]] }), `${ALIAS_RULE}: ${at}.Aliases`],
    ['an address of its choosing', 'frps', on(e => { e.IPAMConfig = { IPv4Address: '10.0.0.2' } }), `not allowed: ${at}.IPAMConfig`],
    ['a name by another field', 'frps', on(e => { e.DNSNames = ['p9m'] }), `not allowed: ${at}.DNSNames`],
    ['a host name, which Docker\'s DNS answers for', 'frps', b => { b.Hostname = 'p9m-registry-cache' }, `${ALIAS_RULE}: Hostname`],
    ['a domain name', 'frps', b => { b.Domainname = 'x' }, `${ALIAS_RULE}: Domainname`],
    ['the sandbox itself there', 'sandbox', b => { b.NetworkingConfig.EndpointsConfig['traefik-net'] = { Aliases: [] } }, `${JOIN_RULE}: ${at}`],
    ['its dns there', 'dns', b => { b.NetworkingConfig.EndpointsConfig['traefik-net'] = { Aliases: ['dns'] } }, `${JOIN_RULE}: ${at}`],
  ])('refused: %s', async (_, service, change, expected) => { expect(await says(service, change)).toBe(expected) })

  it("on its own network the names are free: socat stands there for the registry and the UI", async () => {
    expect(await says('socat', b => { (b.NetworkingConfig.EndpointsConfig[`${SANDBOX}_default`].Aliases).push('registry.other.example') })).toBe('passed')
  })
  it('joining it later (Docker Engine 24): the same names', async () => {
    const labels = changed('frps', () => {}).Labels
    expect(await checkTraefikJoin({ Container: 'a', EndpointConfig: { Aliases: ['frps', SANDBOX] } }, labels, host)).toEqual({ Container: 'a', EndpointConfig: { Aliases: ['frps', SANDBOX] } })
    expect(await refusal(checkTraefikJoin({ Container: 'a', EndpointConfig: { Aliases: ['p9m-registry-cache'] } }, labels, host))).toBe(`${ALIAS_RULE}: EndpointConfig.Aliases`)
    expect(await refusal(checkTraefikJoin({ Container: 'a' }, { ...labels, 'com.docker.compose.service': 'dns' }, host))).toBe(`${JOIN_RULE}: EndpointConfig`)
  })
  it("a sandbox that is called like one of Purgatorium's own services", async () => {
    for (const name of ['p9m-registry-cache', 'p9m-internal', 'p9m-traefik-1']) {
      const its = fakeHost({ isSandboxProject: async p => p === name, network: async n => ({ id: 'n', name: n, labels: { 'com.docker.compose.project': name } }) })
      expect(await refusal(checkCreate(changed('frps', () => {}, {}, name), its)), name).toBe(`${STACK_NAME_RULE}: ${at}.Aliases`)
    }
    // Nobody finds p9m-login or the registry by these names: such a sandbox of 0.25 keeps working
    for (const name of ['p9m-login', 'p9m-executor', 'p9m-registry', 'p9m-registry-cachex']) expect(isStackName(name, 'p9m'), name).toBe(false)
  })
  it('STACK_SERVICES: every service and alias of docker-compose.yml that shares a network with one on traefik-net', () => {
    const { services } = yaml.load(fs.readFileSync('docker-compose.yml', 'utf8')) as { services: Record<string, { networks?: Record<string, { aliases?: string[] } | null> | string[] }> }
    const nets = (s: (typeof services)[string]) => (Array.isArray(s.networks) ? s.networks : Object.keys(s.networks ?? {}))
    const shared = new Set(Object.values(services).filter(s => nets(s).includes('traefik-net')).flatMap(nets))
    const near = Object.entries(services).filter(([, s]) => nets(s).some(n => shared.has(n)))
    const aliases = near.flatMap(([, s]) => (s.networks && !Array.isArray(s.networks) ? Object.values(s.networks).flatMap(n => n?.aliases ?? []) : []))
    // A name with a dot (registry.<domain>, UI_HOST) is no sandbox's
    expect([...STACK_SERVICES].sort()).toEqual([...new Set([...near.map(([k]) => k), ...aliases.filter(a => !a.includes('.') && !a.includes('$'))])].sort())
  })
})
