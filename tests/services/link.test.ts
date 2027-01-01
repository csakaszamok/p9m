import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import yaml from 'js-yaml'
import { insecureConfigWarnings } from '../../services/configWarnings'
import { consoleYaml } from '../../services/consoleTls'
import { grantProblem } from '../../services/appNames'
import { STACK_SERVICES } from '../../services/dockerFilter/sandboxLabels'
import { LINK_NAME, LINK_PORT, LINK_TLS_PORT, linkDomain, linkedHost, linkHost, linkProblem } from '../../services/link'

const env = (LINK_DOMAIN?: string, more: NodeJS.ProcessEnv = {}) => ({ HOST_DOMAIN: 'main.test', LINK_DOMAIN, ...more }) as NodeJS.ProcessEnv

describe('LINK_DOMAIN, the apps domain of the linked server', () => {
  it('empty: no link, and nothing to say', () => {
    for (const v of [undefined, '', '  ']) expect([linkDomain(env(v)), linkProblem(env(v)), linkedHost('shop-web.second.test', env(v))]).toEqual([null, null, false])
  })
  it("the names one label under it are the other server's, no others", () => {
    const e = env(' Second.Test ')
    expect(linkDomain(e)).toBe('second.test')
    for (const h of ['shop-web.second.test', 'shop-db-tcp.second.test']) expect(linkedHost(h, e), h).toBe(true)
    for (const h of ['second.test', '.second.test', 'a.b.second.test', 'shopsecond.test', 'shop.second.test.evil.org', 'shop.main.test', 'a_b.second.test']) expect(linkedHost(h, e), h).toBe(false)
  })
  it('without the egress firewall nothing tells the sandboxes its names, which is said at the start', () => {
    const said = (e: NodeJS.ProcessEnv) => insecureConfigWarnings(e).filter(w => w.includes('LINK_DOMAIN')).length
    expect([said(env('second.test', { EGRESS_FIREWALL: 'off' })), said(env('second.test')), said(env('', { EGRESS_FIREWALL: 'off' }))]).toEqual([1, 0, 0])
  })
  it("link.<HOST_DOMAIN> is this server's own while there is a link: no app takes it", () => {
    const said = (e: NodeJS.ProcessEnv) => grantProblem('link', { rawNames: [], others: [], env: e })
    expect(said(env('second.test'))).toContain("Purgatorium's own name (link)")
    expect(said(env())).toBeNull()
  })
  it('a domain that holds this server\'s own names, or is none, counts for nothing and is said at the start', () => {
    const apps = { APPS_DOMAIN: 'apps.other.org' }
    for (const [v, more] of [['main.test', {}], ['test', {}], ['apps.other.org', apps], ['other.org', apps], ['10.0.0.1', {}], ['a b', {}], ['*.second.test', {}], ['second.test`) || HostSNI(`x', {}]] as const) {
      expect(linkDomain(env(v, more)), v).toBeNull()
      expect(insecureConfigWarnings(env(v, more)).filter(w => w.includes('LINK_DOMAIN')), v).toHaveLength(1)
    }
    // The sandboxes' tokens go to these: under the other server's domain they would go to that server
    for (const key of ['UI_HOST', 'USER_HOST', 'HUB_HOST']) expect(linkDomain(env('company.org', { [key]: 'p9m.company.org' })), key).toBeNull()
    // Beside or under it is another server's
    for (const v of ['second.main.test', 'second.test']) expect([linkDomain(env(v)), insecureConfigWarnings(env(v)).filter(w => w.includes('LINK_DOMAIN'))]).toEqual([v, []])
  })
})

describe("Traefik's routes of the link (dynamic/console.yml)", () => {
  const tcp = (e: NodeJS.ProcessEnv, required: boolean | 'strict' = false) => (yaml.load(consoleYaml('CA\n', required, e)) as any).tcp
  it('none without a link', () => {
    for (const v of [undefined, 'main.test']) expect(Object.keys(tcp(env(v)).routers)).toEqual(['p9m-tcp'])
  })
  it.each([false, 'strict'] as const)("strict %s: the sandboxes' entrance alone leads to the other server, whose TLS stays closed", mode => {
    const { routers, services } = tcp(env('second.test'), mode)
    expect(routers['p9m-linked']).toEqual({ rule: 'HostSNIRegexp(`^[a-z0-9-]+[.]second[.]test$`)', entryPoints: ['insidesecure'], service: 'p9m-linked', tls: { passthrough: true } })
    expect(services['p9m-linked']).toEqual({ loadBalancer: { servers: [{ address: `${LINK_NAME}:${LINK_TLS_PORT}` }] } })
  })
  it("the other server connects to link.<HOST_DOMAIN>, under this server's certificate and, when strict, with one of its own", () => {
    const { routers, services } = tcp(env('second.test'), 'strict')
    expect(linkHost(env())).toBe('link.main.test')
    // No options of its own: the default ones ask for the client certificate
    expect(routers['p9m-link']).toEqual({ rule: 'HostSNI(`link.main.test`)', entryPoints: ['websecure'], service: 'p9m-link', tls: {} })
    expect(services['p9m-link']).toEqual({ loadBalancer: { servers: [{ address: `${LINK_NAME}:${LINK_PORT}` }] } })
  })
})

describe('the two ends in docker-compose.yml and link/', () => {
  const doc = yaml.load(fs.readFileSync('docker-compose.yml', 'utf8')) as any, { services } = doc
  const [main, other] = [services['server-link'], services['server-link-to']]
  const on = (network: string) => Object.keys(services).filter(n => { const w = services[n].networks ?? []; return (Array.isArray(w) ? w : Object.keys(w)).includes(network) }).sort()
  it('each runs only with its setting, with no right, no port and a user of its own', () => {
    expect([main.deploy, other.deploy]).toEqual([{ replicas: '0${LINK_DOMAIN:+1}' }, { replicas: '0${LINK_TO:+1}' }])
    for (const s of [main, other]) {
      expect([s.read_only, s.cap_drop, s.cap_add, s.security_opt, s.ports, s.labels, s.privileged, s.tmpfs]).toEqual([true, ['ALL'], undefined, ['no-new-privileges:true'], undefined, undefined, undefined, undefined])
      expect([s.mem_limit, s.pids_limit, s.restart, s.logging]).toEqual(['256m', 100, 'unless-stopped', services.p9m.logging])
      expect(Object.values<any>(services).filter(o => o.user === s.user)).toHaveLength(1)
      // An upgrade writes link/ anew, which each end reads at its start
      expect(s.depends_on).toEqual({ 'p9m-init': { condition: 'service_completed_successfully', restart: true } })
      expect(s.user).toMatch(/^[1-9]\d+:[1-9]\d+$/)
    }
  })
  it('the web and the executor, which both check the names an app may be granted, know of the link, and neither its key', () => {
    for (const s of ['p9m', 'p9m-executor']) expect([services[s].environment.LINK_DOMAIN, services[s].environment.LINK_KEY], s).toEqual(['${LINK_DOMAIN:-}', undefined])
  })
  it('neither has the full name a sandbox may have: "link" can be one from before 0.27', () => {
    expect(STACK_SERVICES).toEqual(expect.arrayContaining(['server-link', 'server-link-to']))
    expect(STACK_SERVICES.filter(n => n.startsWith('p9m-link'))).toEqual([])
  })
  it("only Traefik reaches the main server's end; the other end is where Traefik is, not on a network of its own", () => {
    expect([main.networks, on('link-net'), doc.networks['link-net'].internal]).toEqual([{ 'link-net': { aliases: [LINK_NAME] } }, ['server-link', 'traefik'], true])
    expect(other.networks).toEqual(['traefik-net'])
  })
  it('the ports are those of frps.toml, and what comes in on the other server goes to the entrance of the outside', () => {
    const frps = fs.readFileSync('link/frps.toml', 'utf8'), frpc = fs.readFileSync('link/frpc.toml', 'utf8')
    expect(frps).toContain(`bindPort = ${LINK_PORT}\n`)
    // One port and no more, and its bytes unread: with frp's https kind Postgres' own start got no answer
    expect(frps).toContain(`\nallowPorts = [{ single = ${LINK_TLS_PORT} }]\n`)
    expect(frpc).toContain('\ntype = "tcp"\n')
    expect(frpc).toMatch(new RegExp(`^remotePort = ${LINK_TLS_PORT}$`, 'm'))
    const outside = services.traefik.command.find((c: string) => c.startsWith('--entrypoints.websecure.address=')).split(':').at(-1)
    expect(frpc).toContain(`localIP = "traefik"\nlocalPort = ${outside}\n`)
    // The key goes only to who has the certificate
    expect(frpc).toMatch(/^transport\.tls\.trustedCaFile = /m)
    expect(frpc).toMatch(/^transport\.tls\.serverName = /m)
  })
})
