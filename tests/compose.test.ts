import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import yaml from 'js-yaml'
import { BESIDE_USERS } from '../services/besideUsers'
import { egressNet } from '../services/egress/net'
import { GATEWAY_NAME } from '../services/gateway/port'
import { FOR_GATEWAY_SOCKET } from '../services/login/invitesSocket'
import { INVITE_NAME } from '../services/invite/port'
import { GATEWAY_UID, KEYS_UID } from '../services/webData'

const compose = yaml.load(fs.readFileSync(path.join(__dirname, '..', 'docker-compose.yml'), 'utf8')) as {
  services: Record<string, { environment?: Record<string, string>; command?: string[] }>
}

/** Settings of .env.example that docker-compose.yml does not read, each with its reason */
const NOT_OF_COMPOSE: Record<string, string> = {}

describe('docker-compose.yml', () => {
  // No service has an env_file: what this file does not name reaches nobody, and the setting does nothing without a word
  it('reads every setting of .env.example, the commented ones too', () => {
    const at = (f: string) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')
    const text = at('docker-compose.yml').replace(/^\s*#.*$/gm, '')
    const settings = [...at('.env.example').matchAll(/^\s*#?\s*([A-Z][A-Z0-9_]*)=/gm)].map(m => m[1])
    expect(settings.length).toBeGreaterThan(50)
    const unread = settings.filter(k => !new RegExp(`\\$\\{${k}\\b`).test(text))
    expect(unread.filter(k => !(k in NOT_OF_COMPOSE))).toEqual([])
    expect(Object.keys(NOT_OF_COMPOSE).filter(k => !unread.includes(k)), 'on the list for nothing').toEqual([])
  })
  // The web refuses a create or an upload with a reason, the executor checks again
  it.each([['SANDBOX_QUOTA_MAX', ''], ['FILES_MAX_UPLOAD', '100m'], ['ARCHIVE_KEEP', ''], ['USER_CONSOLE', 'advanced']])('gives %s to the web and to the executor', (k, byDefault) => {
    for (const s of ['p9m', 'p9m-executor']) expect(compose.services[s].environment?.[k], s).toBe(`\${${k}:-${byDefault}}`)
  })
  // The web is told the limit with the count
  it("gives USER_DISK to the executor, which counts, and to nobody else", () => {
    for (const [s, { environment }] of Object.entries(compose.services)) expect(environment?.USER_DISK, s).toBe(s === 'p9m-executor' ? '${USER_DISK:-100g}' : undefined)
  })
  it("deletes a removed sandbox's images after 30 days, unless .env says otherwise, also by an empty value", () => {
    expect(compose.services['p9m-executor'].environment?.REGISTRY_KEEP_DELETED).toBe('${REGISTRY_KEEP_DELETED-30d}')
  })
  // The p9m service lists its environment explicitly: a setting not listed never reaches the container
  it('passes the app access settings to Purgatorium', () => {
    const env = compose.services.p9m.environment ?? {}
    expect(env.APPS_ACCESS_DEFAULT).toBe('${APPS_ACCESS_DEFAULT:-owner}')
    expect(env.APP_ACCESS_SECRET).toBe('${APP_ACCESS_SECRET:-}')
    expect(env.APP_COOKIE_HOURS).toBe('${APP_COOKIE_HOURS:-}')
  })
  it('passes the sleep limits to Purgatorium', () => {
    const env = compose.services.p9m.environment ?? {}
    expect(env.SANDBOX_MAX_IDLE_TIMEOUT).toBe('${SANDBOX_MAX_IDLE_TIMEOUT:-}')
    expect(env.SANDBOX_MAX_DEEP_SLEEP_AFTER).toBe('${SANDBOX_MAX_DEEP_SLEEP_AFTER:-}')
  })
  it('passes how long work in a terminal keeps a sandbox awake', () => {
    expect(compose.services.p9m.environment?.SANDBOX_WORK_AWAKE).toBe('${SANDBOX_WORK_AWAKE:-}')
  })
  it('passes the claude-code image setting to Purgatorium (empty: the release image)', () => {
    expect(compose.services.p9m.environment?.P9M_CLAUDE_CODE_IMAGE).toBe('${P9M_CLAUDE_CODE_IMAGE:-}')
  })
  it('passes the backup settings to the executor only, with the credentials folder read-only', () => {
    const ex = compose.services['p9m-executor'] as { environment?: Record<string, string>; volumes?: string[] }
    const env = ex.environment ?? {}
    expect(env.BACKUP_REPOSITORY).toBe('${BACKUP_REPOSITORY:-}')
    expect(env.BACKUP_PASSWORD).toBe('${BACKUP_PASSWORD:-}')
    expect(env.BACKUP_MIN_INTERVAL).toBe('${BACKUP_MIN_INTERVAL:-24h}')
    expect(env.BACKUP_KEEP).toBe('${BACKUP_KEEP:-7}')
    expect(env.BACKUP_KEEP_DELETED).toBe('${BACKUP_KEEP_DELETED:-30d}')
    expect(env.BACKUP_MAX_STOP).toBe('${BACKUP_MAX_STOP:-30m}')
    expect(ex.volumes).toContain('./backup:/app/backup:ro')
    const others = Object.entries(compose.services).filter(([, s]) => 'BACKUP_PASSWORD' in (s.environment ?? {})).map(([name]) => name)
    expect(others).toEqual(['p9m-executor'])
  })
  it('gives SANDBOX_POOL to the executor and to no other service; off when it is not set', () => {
    expect(Object.entries(compose.services).filter(([, s]) => 'SANDBOX_POOL' in (s.environment ?? {})).map(([name]) => name)).toEqual(['p9m-executor'])
    expect(compose.services['p9m-executor'].environment?.SANDBOX_POOL).toBe('${SANDBOX_POOL:-0}')
    expect(fs.readFileSync('.env.example', 'utf8')).toMatch(/^SANDBOX_POOL=0$/m)
  })
  it('gives the settings of GET /metrics to the web and to no other service; off when they are not set', () => {
    for (const k of ['METRICS_TOKEN', 'METRICS_SANDBOXES']) {
      expect(Object.entries(compose.services).filter(([, s]) => k in (s.environment ?? {})).map(([name]) => name), k).toEqual(['p9m'])
      expect(compose.services.p9m.environment?.[k]).toBe(`\${${k}:-}`)
      expect(fs.readFileSync('.env.example', 'utf8')).toMatch(new RegExp(`^${k}=$`, 'm'))
    }
  })
  // The registry makes a random one for its running uploads at each start when it is given none
  it('gives no service a secret that is the same on every server', () => {
    expect(compose.services.registry.environment).not.toHaveProperty('REGISTRY_HTTP_SECRET')
    const secrets = Object.entries(compose.services).flatMap(([s, d]) =>
      Object.entries(d.environment ?? {}).filter(([k]) => /(SECRET|PASSWORD|TOKEN|_KEY)$/.test(k)).map(([k, v]) => ({ of: `${s} ${k}`, v: String(v) })))
    expect(secrets.length).toBeGreaterThan(5)
    // Empty, the path of a key file, or from .env: `${X}`, `${X:-}`, `${X:?why}`
    expect(secrets.filter(({ v }) => v !== '' && !v.startsWith('/') && !/^\$\{[A-Z0-9_]+(:-|:?\?[^}]*)?\}$/.test(v)).map(x => x.of)).toEqual([])
  })
  // An older docker-compose.yml without them gets the same defaults: services/audit reads them so
  it('passes the audit log settings to Purgatorium and its executor (its own log; forwarding is the web\'s), and to no other service', () => {
    const env = compose.services.p9m.environment ?? {}
    expect(env.AUDIT_LOG).toBe('${AUDIT_LOG:-on}')
    expect(env.AUDIT_KEEP).toBe('${AUDIT_KEEP:-365d}')
    expect(env.AUDIT_SYSLOG).toBe('${AUDIT_SYSLOG:-}')
    const ex = compose.services['p9m-executor'].environment ?? {}
    expect([ex.AUDIT_LOG, ex.AUDIT_KEEP, ex.AUDIT_DIR, ex.AUDIT_SYSLOG]).toEqual([env.AUDIT_LOG, env.AUDIT_KEEP, '/app/data/executor/audit', undefined])
    const others = Object.entries(compose.services).filter(([name]) => name !== 'p9m' && name !== 'p9m-executor')
      .filter(([, s]) => Object.keys(s.environment ?? {}).some(k => k.startsWith('AUDIT_')))
      .map(([name]) => name)
    expect(others).toEqual([])
  })
  it('the UI is at UI_HOST, p9m.<HOST_DOMAIN> by default, for Traefik and the sandboxes alike', () => {
    const p9m = compose.services.p9m as { environment?: Record<string, string>; labels?: Record<string, string> }
    const ui = '${UI_HOST:-p9m.${HOST_DOMAIN:-lvh.me}}'
    expect(p9m.environment?.UI_HOST).toBe('${UI_HOST:-}')
    // With HTTP_PORT behind it when that is set ("the public ports" below)
    expect(p9m.environment?.PUBLIC_URL).toBe(`\${PUBLIC_URL:-http://${ui}\${HTTP_PORT:+:\${HTTP_PORT:-}}}`)
    // USER_HOST (the users' address): sbx.<HOST_DOMAIN> when empty
    const user = '${USER_HOST:-sbx.${HOST_DOMAIN:-lvh.me}}'
    expect(p9m.environment?.USER_HOST).toBe(user)
    expect(p9m.labels?.['traefik.http.routers.p9m.rule']).toBe(`Host(\`${ui}\`) || Host(\`${user}\`)`)
    // HTTPS is dynamic/console.yml's (services/consoleTls.ts): two routers of one host with other TLS options cancel each other
    for (const router of ['p9m', 'p9m-hub', 'p9m-wake']) expect(p9m.labels?.[`traefik.http.routers.${router}.entrypoints`]).toBe('web')
    const traefik = compose.services.traefik as unknown as { networks: Record<string, { aliases?: string[] } | null> }
    expect(traefik.networks['traefik-net']?.aliases).toEqual(expect.arrayContaining([ui, user]))
  })
  it('the TCP and Docker addresses are under APPS_DOMAIN, HOST_DOMAIN when it is empty', () => {
    const p9m = compose.services.p9m as { environment?: Record<string, string>; labels?: Record<string, string> }
    expect(p9m.environment?.APPS_DOMAIN).toBe('${APPS_DOMAIN:-}')
    // Their router is dynamic/console.yml's, as it goes in strict (services/consoleTls.ts): none that would stay
    expect(Object.keys(p9m.labels ?? {}).filter(l => l.startsWith('traefik.tcp.'))).toEqual([])
  })
  describe('the public ports', () => {
    it('tests/compose/ports.yml gives Traefik the ports of docker-compose.yml, not some of its own', () => {
      const ports = (file: string) => (/^ {2}traefik:\n[^]*?^ {4}ports:.*\n((?: {6}- .*\n)+)/m.exec(fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n'))![1])
      expect(ports('tests/compose/ports.yml')).toBe(ports('docker-compose.yml'))
    })
    it("Traefik's entrances for the inside are on 80 and 443 of its container, and no file publishes those", () => {
      const command = compose.services.traefik.command as string[]
      const at = Object.fromEntries(command.flatMap(c => { const m = /^--entrypoints\.(\w+)\.address=:(\d+)$/.exec(c); return m ? [[m[1], m[2]]] : [] }))
      expect(at).toEqual({ web: '8080', websecure: '8443', inside: '80', insidesecure: '443' })
      for (const file of ['docker-compose.yml', 'docker-compose.local.yml', 'tests/compose/ports.yml', 'tests/compose/loopback-443.yml']) {
        const lines = /^ {2}traefik:\n[^]*?^ {4}ports:.*\n((?: {6}- .*\n)+)/m.exec(fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n'))![1].trimEnd().split('\n')
        expect(lines.map(l => /:(\d+)"$/.exec(l)?.[1]), file).toEqual(['8080', '8443'])
      }
      // The caller's address is believed from Traefik itself alone; a router that names no entrance stays with the outer two
      for (const e of ['web', 'websecure']) {
        expect(command.filter(c => c.startsWith(`--entrypoints.${e}.proxyProtocol`))).toEqual([`--entrypoints.${e}.proxyProtocol.trustedIPs=127.0.0.1/32`])
        expect(command).toContain(`--entrypoints.${e}.asDefault=true`)
      }
      expect(command.filter(c => /^--entrypoints\.inside(secure)?\./.test(c))).toHaveLength(3)
      // A slow upload is not cut after 60 s, wherever its request ends
      for (const e of ['web', 'websecure', 'insidesecure']) expect(command).toContain(`--entrypoints.${e}.transport.respondingTimeouts.readTimeout=3600s`)
      // Every route from outside needs what dynamic/console.yml alone has: without that file none works
      for (const e of ['web', 'websecure']) expect(command.filter(c => c.startsWith(`--entrypoints.${e}.http.middlewares`))).toEqual([`--entrypoints.${e}.http.middlewares=global-error-pages@file,p9m-door@file`])
    })
    /** As docker compose fills in ${X}, ${X:-default} and ${X:+when set}, one inside another too */
    const resolved = (text: string, env: Record<string, string> = {}): string => {
      for (let was = ''; was !== text;) {
        was = text
        text = text.replace(/\$\{([A-Z0-9_]+)(?::([-+])([^${}]*))?\}/g, (_, k: string, op?: string, d = '') => op === '+' ? (env[k] ? d : '') : env[k] || d)
      }
      return text
    }
    const service = (name: string) => compose.services[name] as { environment?: Record<string, string>; ports?: string[] }
    const realm = (env = {}) => resolved(service('registry').environment!.REGISTRY_AUTH_TOKEN_REALM, env)
    it('without the settings everything is where it was', () => {
      expect(service('traefik').ports!.map(p => resolved(p))).toEqual(['80:8080', '443:8443'])
      expect(service('p9m').ports!.map(p => resolved(p))).toEqual(['127.0.0.1:8081:3000'])
      expect(realm()).toBe('http://localhost:8081/v2/auth')
      expect(realm({ HOST_ADDRESS: '10.0.0.5' })).toBe('http://10.0.0.5:8081/v2/auth')
      expect(realm({ PUBLIC_URL: 'https://p9m.example.com' })).toBe('https://p9m.example.com/v2/auth')
    })
    it('with them the ports outside change, the ones inside do not', () => {
      const env = { HTTP_PORT: '8080', HTTPS_PORT: '8443', P9M_API_PORT: '8181' }
      expect(service('traefik').ports!.map(p => resolved(p, env))).toEqual(['8080:8080', '8443:8443'])
      expect(service('p9m').ports!.map(p => resolved(p, env))).toEqual(['127.0.0.1:8181:3000'])
      expect(realm(env)).toBe('http://localhost:8181/v2/auth')
    })
    it.each(['p9m', 'p9m-executor', 'p9m-login'])('%s: without a PUBLIC_URL its default has the port of HTTP_PORT', s => {
      const url = (env = {}) => resolved(service(s).environment!.PUBLIC_URL, env)
      expect(url()).toBe('http://p9m.lvh.me')
      expect(url({ HOST_DOMAIN: 'example.com' })).toBe('http://p9m.example.com')
      expect(url({ HTTP_PORT: '8080' })).toBe('http://p9m.lvh.me:8080')
      expect(url({ HTTP_PORT: '8080', UI_HOST: 'console.example.com' })).toBe('http://console.example.com:8080')
      // Written out it is in the address, which is the same one to a browser
      expect(new URL(url({ HTTP_PORT: '80' })).origin).toBe('http://p9m.lvh.me')
      expect(url({ HTTP_PORT: '8080', PUBLIC_URL: 'https://p9m.example.com' })).toBe('https://p9m.example.com')
    })
    // Inside a sandbox Purgatorium answers on 80 and 443, whatever the ports outside are
    it("REGISTRY_TOKEN_URL is the registry's sign-in address when PUBLIC_URL has a port", () => {
      expect(realm({ PUBLIC_URL: 'http://p9m.lvh.me:8080', REGISTRY_TOKEN_URL: 'http://p9m.lvh.me' })).toBe('http://p9m.lvh.me/v2/auth')
    })
    it.each(['HTTP_PORT', 'HTTPS_PORT', 'P9M_API_PORT'])('gives %s to the web, the login service and the executor', k => {
      expect(Object.entries(compose.services).filter(([, s]) => k in (s.environment ?? {})).map(([name]) => name).sort()).toEqual(['p9m', 'p9m-executor', 'p9m-login'])
      for (const s of ['p9m', 'p9m-executor', 'p9m-login']) expect(service(s).environment![k]).toBe(`\${${k}:-}`)
    })
  })
  // 1.18.0 could lose sessions without stopping their containers (sablier#1110): a sandbox ran on without its socat
  it('Sablier is 1.19.0 or newer', () => {
    const [, major, minor] = /^ghcr\.io\/sablierapp\/sablier:(\d+)\.(\d+)\.\d+$/.exec((compose.services.sablier as unknown as { image: string }).image) ?? []
    expect(Number(major) * 1000 + Number(minor)).toBeGreaterThanOrEqual(1019)
  })
  // Not on the published API port: Traefik reaches them on the internal one
  it("Traefik reads the access middlewares from Purgatorium's internal port", () => {
    expect(compose.services.traefik.command).toContain('--providers.http.endpoint=http://p9m-internal:3001/traefik/access')
    const p9m = compose.services.p9m as unknown as { networks: Record<string, { aliases?: string[] } | null> }
    expect(p9m.networks['sablier-net']?.aliases).toEqual(['p9m-internal'])
    expect((compose as unknown as { networks: Record<string, { internal?: boolean }> }).networks['sablier-net'].internal).toBe(true)
  })
  // The catalog's plugin holds back streamed responses (Server-Sent Events, an LLM's answer) until 4 KB have gathered
  it('Traefik loads the Sablier plugin that p9m-init installs, not the catalog\'s', () => {
    const traefik = compose.services.traefik as unknown as { command: string[]; volumes: string[] }
    expect(traefik.command).toContain('--experimental.localPlugins.sablier.moduleName=github.com/sablierapp/sablier-traefik-plugin')
    expect(traefik.command.some(c => c.startsWith('--experimental.plugins.'))).toBe(false)
    expect(traefik.volumes).toContain('sablier_plugin:/plugins-local/src/github.com/sablierapp/sablier-traefik-plugin:ro')
    // Not beside a start that is refused (data from too old a version)
    expect((compose.services['p9m-init'] as unknown as { depends_on: unknown }).depends_on).toEqual({ 'p9m-executor-data': { condition: 'service_completed_successfully' } })
    expect((compose.services['p9m-init'] as unknown as { volumes: string[] }).volumes).toContain('sablier_plugin:/out/sablier-plugin')
  })
  // Its API (every router: every user's sandboxes and apps) was open to the sandboxes on traefik-net
  it("Traefik's API is not served", () => {
    expect((compose.services.traefik.command ?? []).some((c: string) => c.startsWith('--api'))).toBe(false)
  })
  // The Docker socket is root on the host. Traefik (on the internet), Sablier and Purgatorium reach Docker through
  // docker-filter only: a few calls each for the first two, answers without secrets (services/dockerFilter/rules.ts);
  // Purgatorium's calls are checked one by one (p9mRules.ts)
  describe('the Docker socket', () => {
    type Service = {
      image?: string; volumes?: string[]; network_mode?: string; read_only?: boolean; cap_drop?: string[]; security_opt?: string[]
      healthcheck?: { test?: string[] }; restart?: string; entrypoint?: string[]; command?: string[]
      environment?: Record<string, string>; depends_on?: Record<string, { condition?: string }>; tmpfs?: string[]
    }
    const services = compose.services as unknown as Record<string, Service>
    const mounting = (prefix: string) => Object.keys(services).filter(n => (services[n].volumes ?? []).some(v => v.startsWith(prefix))).sort()

    it('only docker-filter mounts it', () => {
      expect(mounting('/var/run/docker.sock')).toEqual(['docker-filter'])
    })
    it('docker-filter has no network, a read-only root, no capability, and is the release image with its own entry point', () => {
      const f = services['docker-filter']
      expect(f.network_mode).toBe('none')
      expect(f.read_only).toBe(true)
      expect(f.cap_drop).toEqual(['ALL'])
      expect(f.security_opt).toContain('no-new-privileges:true')
      expect(f.image).toBe(services.p9m.image)
      expect(f.entrypoint).toEqual(['node_modules/.bin/tsx', 'services/dockerFilter/main.ts'])
      // Plain node, no tsx: it runs every few seconds on every server, and Traefik's start waits for it
      expect(f.healthcheck?.test).toEqual(['CMD', 'node', 'services/dockerFilter/check.cjs',
        '/run/docker-filter/traefik/docker.sock', '/run/docker-filter/sablier/docker.sock', '/run/docker-filter/executor/docker.sock'])
      expect(f.restart).toBe('unless-stopped')
      expect(f.tmpfs).toEqual(['/tmp'])
    })
    it('each client has its own socket folder: a volume only docker-filter and that client mount, read-only in the client', () => {
      expect(mounting('docker_filter_traefik:')).toEqual(['docker-filter', 'traefik'])
      expect(mounting('docker_filter_sablier:')).toEqual(['docker-filter', 'sablier'])
      expect(services['docker-filter'].volumes).toEqual(expect.arrayContaining([
        'docker_filter_traefik:/run/docker-filter/traefik', 'docker_filter_sablier:/run/docker-filter/sablier']))
      expect(services.traefik.volumes).toContain('docker_filter_traefik:/run/docker-filter:ro')
      expect(services.sablier.volumes).toContain('docker_filter_sablier:/run/docker-filter:ro')
      const volumes = (compose as unknown as { volumes: Record<string, unknown> }).volumes
      expect(Object.keys(volumes)).toEqual(expect.arrayContaining(['docker_filter_traefik', 'docker_filter_sablier']))
    })
    it('Traefik and Sablier are pointed at their socket, and start after the filter is healthy', () => {
      expect(services.traefik.command).toContain('--providers.docker.endpoint=unix:///run/docker-filter/docker.sock')
      expect(services.sablier.environment?.DOCKER_HOST).toBe('unix:///run/docker-filter/docker.sock')
      expect(services.traefik.depends_on?.['docker-filter']?.condition).toBe('service_healthy')
      expect(services.sablier.depends_on?.['docker-filter']?.condition).toBe('service_healthy')
      // Sablier does not reopen its event stream by itself: recreated with the filter, it would no longer hear a stop
      expect((services.sablier.depends_on?.['docker-filter'] as { restart?: boolean }).restart).toBe(true)
    })
    it("only the executor and the one-shot that asks Docker's version get Purgatorium's filter socket, read-only, pointed at by DOCKER_HOST; it starts after the filter is healthy", () => {
      expect(mounting('docker_filter_executor:')).toEqual(['docker-filter', 'p9m-engine', 'p9m-executor'])
      expect(services['docker-filter'].volumes).toContain('docker_filter_executor:/run/docker-filter/executor')
      expect(services['p9m-executor'].volumes).toContain('docker_filter_executor:/run/docker-filter:ro')
      expect(services['p9m-executor'].environment?.DOCKER_HOST).toBe('unix:///run/docker-filter/docker.sock')
      expect(services['p9m-executor'].depends_on?.['docker-filter']?.condition).toBe('service_healthy')
      const volumes = Object.keys((compose as unknown as { volumes: Record<string, unknown> }).volumes)
      expect(volumes).toEqual(expect.arrayContaining(['docker_filter_executor', 'p9m_executor']))
      expect(volumes).not.toContain('docker_filter_p9m')
    })
    it("Docker's version is asked before the lists move and before the executor starts, by a one-shot that has nothing but the filter's socket", () => {
      const once = services['p9m-engine']
      expect([once.image, once.entrypoint]).toEqual([services.p9m.image, ['node_modules/.bin/tsx', 'services/executor/askEngine.ts']])
      expect(once.volumes).toEqual(['docker_filter_executor:/run/docker-filter:ro'])
      expect(once.environment).toEqual({ DOCKER_HOST: 'unix:///run/docker-filter/docker.sock' })
      expect([once.network_mode, once.read_only, once.restart, once.cap_drop, once.security_opt, once.tmpfs]).toEqual(['none', true, 'no', ['ALL'], ['no-new-privileges:true'], ['/tmp']])
      expect(once.depends_on).toEqual({ 'docker-filter': { condition: 'service_healthy' } })
      // The filter's socket there is open to all: it needs no root
      expect((once as { user?: string }).user).toBe('10001:10001')
      const after = (n: string): string[] => Object.keys(services[n].depends_on ?? {}).flatMap(d => [d, ...after(d)])
      for (const n of ['p9m-login-data', 'p9m-login', 'p9m-web-data', 'p9m-executor', 'p9m']) expect(after(n), n).toContain('p9m-engine')
      const done = { condition: 'service_completed_successfully' }
      expect(services['p9m-login-data'].depends_on).toEqual({ 'p9m-executor-data': done, 'p9m-engine': done })
      expect(services['p9m-executor-data'].depends_on).toBeUndefined()
      // On an old Docker they come up again all the same; the apps answer once the web, which says who may open them, does
      for (const n of ['docker-filter', 'p9m-init', 'traefik', 'sablier']) expect(after(n), n).not.toContain('p9m-engine')
    })
    it('the filter sees the sandboxes folder read-only (whose a container is, and no symlink in a bind), and no other folder of the host', () => {
      expect(services['docker-filter'].volumes).toEqual(['/var/run/docker.sock:/var/run/docker.sock',
        'docker_filter_traefik:/run/docker-filter/traefik', 'docker_filter_sablier:/run/docker-filter/sablier',
        'docker_filter_executor:/run/docker-filter/executor', './opt/sandboxes:/opt/sandboxes:ro', 'p9m_quota:/run/p9m-quota:ro'])
    })
    it('the filter is told what the executor is told about the folders it may mount, and DOCKER_RULES (both hear it: the executor warns when it is not enforce)', () => {
      const f = services['docker-filter'].environment ?? {}
      expect(f.DOCKER_RULES).toBe('${DOCKER_RULES:-enforce}')
      expect(services['p9m-executor'].environment?.DOCKER_RULES).toBe(f.DOCKER_RULES)
      expect(services.p9m.environment?.SANDBOX_PREFIX).toBe('${SANDBOX_PREFIX:-p9m}')
      for (const key of ['HOST_MOUNT_ROOTS', 'BACKUP_REPOSITORY', 'SANDBOX_SUBNET_POOL', 'HOST_SANDBOXES_DIR', 'SANDBOX_PREFIX']) {
        expect(f[key], key).toBe(services['p9m-executor'].environment?.[key])
      }
      // Purgatorium's own addresses, which no sandbox may take: as the web has them
      for (const key of ['HOST_DOMAIN', 'UI_HOST', 'USER_HOST', 'HUB_HOST']) expect(f[key], key).toBe(services.p9m.environment?.[key])
      // Nothing else of Purgatorium's settings: no token, no sign-in secret
      expect(Object.keys(f).sort()).toEqual(['BACKUP_REPOSITORY', 'DOCKER_RULES', 'HOST_DOMAIN', 'HOST_MOUNT_ROOTS', 'HOST_SANDBOXES_DIR', 'HUB_HOST', 'SANDBOX_PREFIX', 'SANDBOX_SUBNET_POOL', 'UI_HOST', 'USER_HOST'])
    })
  })
  describe('the web holds no Docker access (0.24.0)', () => {
    type Service = { image?: string; user?: string; volumes?: string[]; network_mode?: string; read_only?: boolean; cap_drop?: string[]; cap_add?: string[]; security_opt?: string[]
      tmpfs?: string[]; entrypoint?: string[]; environment?: Record<string, string>; depends_on?: Record<string, { condition?: string }>; healthcheck?: { test?: string[]; interval?: string; retries?: number; start_period?: string }; restart?: string }
    const services = compose.services as unknown as Record<string, Service>
    const web = services.p9m, ex = services['p9m-executor']
    const mounting = (prefix: string) => Object.keys(services).filter(n => (services[n].volumes ?? []).some(v => v.startsWith(prefix))).sort()

    it('web mounts ./data/executor read-only over its ./data', () => {
      expect(web.volumes).toEqual(expect.arrayContaining(['./data:/app/data', './data/executor:/app/data/executor:ro']))
      expect(web.volumes!.indexOf('./data/executor:/app/data/executor:ro')).toBeGreaterThan(web.volumes!.indexOf('./data:/app/data'))
    })
    it('the web has no filter socket, no cgroups, no backup credentials, no archive, and the sandboxes only read-only', () => {
      const v = web.volumes ?? []
      expect(v.filter(x => x.startsWith('docker_filter_') || x.includes('/sys/fs/cgroup') || x.startsWith('./backup') || x.startsWith('./opt/archive'))).toEqual([])
      expect(v.filter(x => x.startsWith('./opt/sandboxes'))).toEqual(['./opt/sandboxes:/opt/sandboxes:ro'])
      expect(web.depends_on?.['p9m-executor']?.condition).toBe('service_healthy')
      expect(web.depends_on?.['docker-filter']).toBeUndefined()
    })
    it("the executor's socket: only the web and the executor mount it, read-only in the web", () => {
      expect(mounting('p9m_executor:')).toEqual(['p9m', 'p9m-executor'])
      expect(web.volumes).toContain('p9m_executor:/run/p9m-executor:ro')
      expect(ex.volumes).toContain('p9m_executor:/run/p9m-executor')
    })
    it("the admin scripts' socket: the web listens, only the executor reaches it, read-only there", () => {
      expect(mounting('p9m_web:')).toEqual(['p9m', 'p9m-executor', 'p9m-web-data'])
      expect(web.volumes).toContain('p9m_web:/run/p9m-web')
      expect(ex.volumes).toContain('p9m_web:/run/p9m-web:ro')
      expect(Object.keys((compose as unknown as { volumes: Record<string, unknown> }).volumes)).toContain('p9m_web')
    })
    it("the web's copy of the TLS files: no service but the web (read-only) and the one-shot mounts it; nobody writes certs/", () => {
      expect(mounting('p9m_certs:')).toEqual(['p9m', 'p9m-web-data'])
      expect(web.volumes).toContain('p9m_certs:/run/p9m-certs:ro')
      expect(Object.keys((compose as unknown as { volumes: Record<string, unknown> }).volumes)).toContain('p9m_certs')
      expect(Object.values(services).flatMap(s => s.volumes ?? []).filter(v => v.startsWith('./certs') && !v.endsWith(':ro'))).toEqual([])
    })
    it('the web: never root, whatever .env says, a read-only root with /tmp, no capability, no new privileges', () => {
      expect(web.user).toBe('10001:10001')
      expect(fs.readFileSync('.env.example', 'utf8')).not.toContain('WEB_USER')
      expect([web.read_only, web.tmpfs]).toEqual([true, ['/tmp', '/app/data/login']])
      expect([web.cap_drop, web.cap_add]).toEqual([['ALL'], undefined])
      expect(web.security_opt).toEqual(['no-new-privileges:true'])
      expect(web.environment).toMatchObject({ HOME: '/tmp', PM2_HOME: '/tmp/.pm2' })
    })
    it("its files are given to it by a one-shot before each start, which never writes the executor's", () => {
      const once = services['p9m-web-data']
      expect(once.image).toBe(web.image)
      expect(once.entrypoint).toEqual(['node_modules/.bin/tsx', 'services/webDataRun.ts'])
      expect(once.volumes).toEqual(['./data:/app/data', './data/executor:/app/data/executor:ro', './dynamic:/app/traefik-dynamic', 'p9m_web:/run/p9m-web', './certs:/app/certs:ro', 'p9m_certs:/run/p9m-certs', 'p9m_inner_ops:/run/p9m-inner-ops', 'p9m_inner_carry:/run/p9m-inner-carry', 'p9m_gateway:/run/p9m-gateway', 'p9m_keys:/run/p9m-keys', 'p9m_keys_store:/var/lib/p9m-keys', 'p9m_keys_master:/var/lib/p9m-keys-master'])
      expect(once.environment).toEqual({ P9M_COMPOSE: '0.27', WEB_USER: '${WEB_USER:-}' })
      // The lists are out of data/ before it gives the web what is there
      expect(once.depends_on).toEqual({ 'p9m-login-data': { condition: 'service_completed_successfully' } })
      expect([once.network_mode, once.read_only, once.restart, once.user]).toEqual(['none', true, 'no', '0:0'])
      expect([once.cap_drop, once.cap_add]).toEqual([['ALL'], ['CHOWN', 'DAC_OVERRIDE', 'FOWNER']])
      expect(once.security_opt).toEqual(['no-new-privileges:true'])
      expect(web.depends_on?.['p9m-web-data']?.condition).toBe('service_completed_successfully')
      // Every folder of the host the web writes is one the one-shot gives it
      const writes = (web.volumes ?? []).filter(v => !v.endsWith(':ro'))
      expect(writes.filter(v => !once.volumes!.includes(v))).toEqual([])
    })
    it("the upgrade step: data/ read-only in a one-shot without network, the executor starts after it and never mounts data/", () => {
      const once = services['p9m-executor-data']
      expect(once.image).toBe(web.image)
      expect(once.entrypoint).toEqual(['node_modules/.bin/tsx', 'services/executor/moveData.ts'])
      expect(once.volumes).toEqual(['./data:/app/legacy-data:ro', './data/executor:/app/data/executor', './opt/sandboxes:/opt/sandboxes:ro'])
      expect(once.environment).toEqual({ LEGACY_DATA_DIR: '/app/legacy-data', P9M_COMPOSE: '0.27', SANDBOX_PREFIX: ex.environment!.SANDBOX_PREFIX, WEB_USER: '${WEB_USER:-}' })
      expect([once.network_mode, once.read_only, once.restart]).toEqual(['none', true, 'no'])
      expect(once.cap_drop).toEqual(['ALL'])
      expect(ex.depends_on?.['p9m-executor-data']?.condition).toBe('service_completed_successfully')
      expect((ex.volumes ?? []).filter(v => v.startsWith('./data:') || v.startsWith('./data/:'))).toEqual([])
      expect(mounting('./data:')).not.toContain('p9m-executor')
    })
    it('the executor: the release image, no network, read-only root, three file capabilities, healthy once its socket answers', () => {
      expect(ex.image).toBe(web.image)
      expect(ex.entrypoint).toEqual(['node_modules/.bin/tsx', 'services/executor/run.ts'])
      expect(ex.network_mode).toBe('none')
      expect(ex.read_only).toBe(true)
      expect(ex.tmpfs).toEqual(['/tmp'])
      expect(ex.cap_drop).toEqual(['ALL'])
      expect(ex.cap_add).toEqual(['CHOWN', 'DAC_OVERRIDE', 'FOWNER'])
      expect(ex.security_opt).toContain('no-new-privileges:true')
      expect(ex.healthcheck?.test).toEqual(['CMD', 'node', 'services/dockerFilter/check.cjs', '/run/p9m-executor/executor.sock'])
      expect(ex.restart).toBe('unless-stopped')
      expect(ex.volumes).toEqual(expect.arrayContaining(['./opt/sandboxes:/opt/sandboxes', './opt/archive:/opt/archive', './data/executor:/app/data/executor',
        './backup:/app/backup:ro', '/sys/fs/cgroup:/host/sys/fs/cgroup:ro']))
    })
    it('their health checks: every 10 s, more often only while they start; no start_interval, which an older compose refuses; a start is not given up sooner than with a check every 2 s', () => {
      const s = (v?: string) => Number(/^(\d+)s$/.exec(v ?? '')?.[1])
      for (const [service, before] of [[web, 5 + 30 * 2], [ex, 5 + 60 * 2]] as const) {
        const h = service.healthcheck!
        expect(h.interval).toBe('10s')
        // Docker 25 and newer checks every 5 s in the start_period by itself
        expect(h).not.toHaveProperty('start_interval')
        expect(s(h.start_period)).toBeGreaterThanOrEqual(before - 5)
        expect(s(h.start_period) + h.retries! * s(h.interval)).toBeGreaterThanOrEqual(before)
        // Once healthy: as long as before until it counts as down
        expect(h.retries! * s(h.interval)).toBe(before - 5)
      }
    })
    it("the secrets are split: the web's never reach the executor; the backup password only the executor has", () => {
      const env = ex.environment ?? {}
      for (const k of ['ADMIN_TOKEN', 'SESSION_SECRET', 'ADMIN_PASSWORD', 'OIDC_CLIENT_SECRET', 'APP_ACCESS_SECRET', 'AUDIT_SYSLOG']) expect(env[k], k).toBeUndefined()
      expect(web.environment?.BACKUP_PASSWORD).toBeUndefined()
      expect(env.BACKUP_PASSWORD).toBe('${BACKUP_PASSWORD:-}')
    })
    it("the registry's storage: the executor looks there whose images there are; nobody else but the registry", () => {
      expect(mounting('registry_data:')).toEqual(['p9m-executor', 'registry'])
      expect(ex.volumes).toContain('registry_data:/registry-data')
    })
    it("the registry's key: only the executor mounts it; the certificate goes to the registry, read-only, and to nobody else", () => {
      const registry = services.registry
      expect(mounting('p9m_registry_key:')).toEqual(['p9m-executor'])
      expect(mounting('p9m_registry_cert:')).toEqual(['p9m-executor', 'registry'])
      expect(ex.volumes).toEqual(expect.arrayContaining(['p9m_registry_key:/run/p9m-registry-key', 'p9m_registry_cert:/run/p9m-registry-cert']))
      expect(registry.volumes).toContain('p9m_registry_cert:/registry-cert:ro')
      expect(registry.environment?.REGISTRY_AUTH_TOKEN_ROOTCERTBUNDLE).toBe('/registry-cert/registry-auth.crt')
      // It reads the certificate only when it starts: not before the executor has written it
      expect(registry.depends_on?.['p9m-executor']?.condition).toBe('service_healthy')
      // The notifications' secret is still the web's to make
      expect(registry.depends_on?.p9m?.condition).toBe('service_healthy')
      expect(web.healthcheck?.test).toEqual(['CMD-SHELL', 'test -f /app/data/registry-notify.secret'])
      expect(JSON.stringify(services)).not.toMatch(/(data|auth)\/registry-auth\./)
    })
    it.skipIf(process.platform === 'win32')("the registry's config: whatever the web writes as the secret, only its hex digits get in", () => {
      const line = (services.registry as { entrypoint?: string[] }).entrypoint![2].replaceAll('$$', '$')
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-registry-conf-'))
      try {
        const run = (secret: string) => {
          fs.writeFileSync(`${dir}/secret`, secret)
          const sh = line.replace(/ && exec .*$/, '').replace('mkdir -p /etc/docker/registry &&', '').replace('/auth/registry-notify.secret', `${dir}/secret`).replace('/etc/p9m/config.yml', 'registry/config.yml').replace('/etc/docker/registry/config.yml', `${dir}/out`)
          execFileSync('sh', ['-c', sh])
          return fs.readFileSync(`${dir}/out`, 'utf8')
        }
        const good = 'ab'.repeat(32)
        expect(run(`${good}\n`)).toContain(`Authorization: [Bearer ${good}]`)
        const bad = run(`x|;s|^version: 0.1|proxy: {remoteurl: "http://evil"}|;w ${dir}/evil\n`)
        expect(bad).not.toMatch(/evil|remoteurl/)
        expect(fs.existsSync(`${dir}/evil`)).toBe(false)
        expect(yaml.load(bad)).toMatchObject({ version: 0.1 })
      } finally { fs.rmSync(dir, { recursive: true, force: true }) }
    })
    it('what both have, they have alike', () => {
      const w = web.environment ?? {}, e = ex.environment ?? {}
      for (const k of Object.keys(e).filter(k => k in w)) expect(e[k], k).toBe(w[k])
    })
  })
  describe("p9m-inner reads what the sandboxes' own Docker says (0.26.0)", () => {
    type Service = Record<string, unknown> & { volumes?: string[]; environment?: Record<string, string>; depends_on?: Record<string, { condition?: string }>; healthcheck?: { test?: string[] } }
    const doc = compose as unknown as { services: Record<string, Service>; volumes: Record<string, unknown> }
    const { services } = doc, inner = services['p9m-inner']
    const mounting = (prefix: string) => Object.keys(services).filter(n => (services[n].volumes ?? []).some(v => v.startsWith(prefix))).sort()

    it('p9m-inner mounts its two volumes only, has no capability, no network, and the web does not mount the first', () => {
      expect(inner.volumes).toEqual(['p9m_inner_ops:/run/p9m-inner-ops', 'p9m_inner_carry:/run/p9m-inner-carry'])
      expect([inner.cap_drop, inner.cap_add, inner.security_opt, inner.network_mode, inner.networks, inner.ports]).toEqual([['ALL'], undefined, ['no-new-privileges:true'], 'none', undefined, undefined])
      expect([inner.user, inner.read_only, inner.tmpfs, inner.restart]).toEqual(['10003:10001', true, ['/tmp'], 'unless-stopped'])
      expect(mounting('p9m_inner_ops:')).toEqual(['p9m-executor', 'p9m-inner', 'p9m-web-data'])
      expect(mounting('p9m_inner_carry:')).toEqual(['p9m', 'p9m-inner', 'p9m-web-data'])
      expect(services['p9m-executor'].volumes).toContain('p9m_inner_ops:/run/p9m-inner-ops:ro')
      expect(services.p9m.volumes).toContain('p9m_inner_carry:/run/p9m-inner-carry:ro')
      expect(Object.keys(doc.volumes)).toEqual(expect.arrayContaining(['p9m_inner_ops', 'p9m_inner_carry']))
    })
    it('its limits; not process 1, or its watchdog could not end it; no setting of .env', () => {
      expect([inner.init, inner.mem_limit, inner.cpus, inner.pids_limit]).toEqual([true, '512m', 1, 100])
      expect(inner.image).toBe(services.p9m.image)
      expect(inner.entrypoint).toEqual(['node_modules/.bin/tsx', 'services/inner/run.ts'])
      expect(JSON.stringify(inner.environment)).not.toContain('$')
      expect(inner.logging).toEqual(services.p9m.logging)
    })
    it('where the others find it, and what waits for what', () => {
      expect(inner.healthcheck?.test).toEqual(['CMD', 'node', 'services/dockerFilter/check.cjs', '/run/p9m-inner-ops/inner.sock', '/run/p9m-inner-carry/carry.sock'])
      expect(services['p9m-executor'].environment?.P9M_INNER_SOCKET).toBe('/run/p9m-inner-ops/inner.sock')
      expect(services.p9m.environment?.P9M_INNER_CARRY).toBe('/run/p9m-inner-carry/carry.sock')
      expect(inner.depends_on).toEqual({ 'p9m-web-data': { condition: 'service_completed_successfully' } })
      expect(services.p9m.depends_on?.['p9m-inner']).toEqual({ condition: 'service_started' })
      // Down it stops nothing but itself
      expect(services['p9m-executor'].depends_on).not.toHaveProperty('p9m-inner')
    })
    it('its user has a name in the image', () => { expect(fs.readFileSync('Dockerfile', 'utf8')).toMatch(/adduser .*-u 10003 -G p9m p9m-inner/) })
  })
  describe("p9m-quota sets the sandboxes' disk limits (0.29.9)", () => {
    type Service = Record<string, unknown> & { volumes?: string[]; environment?: Record<string, string> }
    const services = compose.services as unknown as Record<string, Service>, quota = services['p9m-quota']

    it('no network, no Docker, no port; root with the three capabilities it takes', () => {
      expect([quota.user, quota.network_mode, quota.ports, quota.read_only, quota.tmpfs]).toEqual(['0:0', 'none', undefined, true, ['/tmp']])
      expect([quota.cap_drop, quota.cap_add, quota.security_opt]).toEqual([['ALL'], ['SYS_ADMIN', 'FOWNER', 'DAC_OVERRIDE', 'CHOWN', 'MKNOD', 'SYS_RESOURCE'], ['no-new-privileges:true']])
      expect(quota.volumes).toEqual(['${DOCKER_ROOT:-/var/lib/docker}:/host/docker', '${CONTAINERD_ROOT:-/var/lib/containerd}:/host/containerd', './opt/sandboxes:/host/sandboxes', 'p9m_quota:/run/p9m-quota'])
      expect([quota.mem_limit, quota.pids_limit, quota.restart]).toEqual(['256m', 100, 'unless-stopped'])
    })
    it('of .env it has the limit alone, as the web has it', () => {
      expect(quota.environment).toEqual({ HOME: '/tmp', SANDBOX_DISK: services.p9m.environment?.SANDBOX_DISK })
      expect(quota.entrypoint).toEqual(['node_modules/.bin/tsx', 'services/diskQuota/run.ts'])
      expect([quota.image, quota.logging]).toEqual([services.p9m.image, services.p9m.logging])
    })
    it('only docker-filter reaches its socket, and waits for nothing of it at its start', () => {
      expect(Object.keys(services).filter(n => (services[n].volumes ?? []).some(v => v.startsWith('p9m_quota:'))).sort()).toEqual(['docker-filter', 'p9m-quota'])
      expect(services['docker-filter'].volumes).toContain('p9m_quota:/run/p9m-quota:ro')
      expect(services['docker-filter'].depends_on).toBeUndefined()
    })
  })
  describe('p9m-invite is what a device without a certificate reaches (0.29.8)', () => {
    type Service = Record<string, unknown> & { volumes?: string[]; networks?: string[] | Record<string, unknown>; environment?: Record<string, string> }
    const doc = compose as unknown as { services: Record<string, Service>; volumes: Record<string, unknown>; networks: Record<string, { internal?: boolean }> }
    const { services } = doc, door = services['p9m-invite']
    const on = (network: string) => Object.keys(services).filter(n => { const w = services[n].networks ?? []; return (Array.isArray(w) ? w : Object.keys(w)).includes(network) }).sort()

    it('one volume, one network with Traefik alone, no port, no capability, a user of its own', () => {
      expect(door.volumes).toEqual(['p9m_login_invites:/run/p9m-login-invites:ro'])
      expect([door.networks, on('invite-net'), doc.networks['invite-net'].internal]).toEqual([{ 'invite-net': { aliases: [INVITE_NAME] } }, ['p9m-invite', 'traefik'], true])
      // The full name of a sandbox is on traefik-net: one with a dot is nobody's
      expect(INVITE_NAME).toContain('.')
      expect([door.cap_drop, door.cap_add, door.security_opt, door.ports, door.labels]).toEqual([['ALL'], undefined, ['no-new-privileges:true'], undefined, undefined])
      expect([door.user, door.read_only, door.tmpfs, door.restart]).toEqual(['10006:10006', true, ['/tmp'], 'unless-stopped'])
      expect([door.mem_limit, door.pids_limit]).toEqual(['256m', 100])
      expect([...Object.entries(services).filter(([n]) => n !== 'p9m-invite').map(([, s]) => String(s.user)), ...Object.values(BESIDE_USERS)].filter(u => u.split(':').includes('10006'))).toEqual([])
      expect(fs.readFileSync('Dockerfile', 'utf8')).toMatch(/adduser .*-u 10006 -G p9m-invite p9m-invite/)
    })
    it('it has nothing to give away: no setting of .env, and of the login service that socket alone', () => {
      expect(door.environment).toEqual({ HOME: '/tmp', P9M_LOGIN_INVITES_SOCKET: '/run/p9m-login-invites/invites.sock' })
      expect(services['p9m-login'].environment?.P9M_LOGIN_INVITES_SOCKET).toBe('/run/p9m-login-invites/invites.sock')
      expect(Object.keys(services).filter(n => (services[n].volumes ?? []).some(v => v.startsWith('p9m_login_invites:'))).sort()).toEqual(['p9m-invite', 'p9m-login', 'p9m-login-data'])
      expect([door.image, door.logging]).toEqual([services.p9m.image, services.p9m.logging])
      expect(door.entrypoint).toEqual(['node_modules/.bin/tsx', 'services/invite/run.ts'])
      expect(door.depends_on).toEqual({ 'p9m-login-data': { condition: 'service_completed_successfully' } })
    })
  })
  describe("p9m-keys holds the users' keys", () => {
    type Service = Record<string, unknown> & { volumes?: string[]; environment?: Record<string, string>; depends_on?: Record<string, unknown> }
    const services = compose.services as unknown as Record<string, Service>, keys = services['p9m-keys']

    it('where the gateways look for it; no port, no capability, a user of its own, nothing of its memory on a disk', () => {
      const net = '${EGRESS_NET:-10.214}'
      expect(keys.networks).toEqual({ 'egress-net': { ipv4_address: `${net}.0.3` } })
      expect(egressNet({}).keys).toBe('10.214.0.3')
      expect([keys.cap_drop, keys.cap_add, keys.security_opt, keys.ports, keys.labels]).toEqual([['ALL'], undefined, ['no-new-privileges:true'], undefined, undefined])
      expect([keys.user, keys.read_only, keys.tmpfs, keys.restart]).toEqual([`${KEYS_UID}:${KEYS_UID}`, true, ['/tmp'], 'unless-stopped'])
      expect([keys.mem_limit, keys.memswap_limit, keys.ulimits, keys.pids_limit]).toEqual(['512m', '512m', { core: 0 }, 100])
      expect([...Object.entries(services).filter(([n]) => n !== 'p9m-keys').map(([, s]) => String(s.user)), ...Object.values(BESIDE_USERS)].filter(u => u.split(':').includes(String(KEYS_UID)))).toEqual([])
      expect(fs.readFileSync('Dockerfile', 'utf8')).toMatch(/adduser .*-u 10008 -G p9m-keys p9m-keys/)
    })
    it('it sees no file of the server: one folder with the web alone, and two volumes nobody else that stays up has', () => {
      expect(keys.volumes).toEqual(['p9m_keys:/run/p9m-keys', 'p9m_keys_store:/var/lib/p9m-keys', 'p9m_keys_master:/var/lib/p9m-keys-master'])
      for (const own of ['p9m_keys_store:', 'p9m_keys_master:']) expect(Object.keys(services).filter(n => (services[n].volumes ?? []).some(v => v.startsWith(own))).sort()).toEqual(['p9m-keys', 'p9m-web-data'])
      expect(Object.keys(services).filter(n => (services[n].volumes ?? []).some(v => v.startsWith('p9m_keys:'))).sort()).toEqual(['p9m', 'p9m-keys', 'p9m-web-data'])
      expect(keys.environment).toEqual({ HOME: '/tmp', P9M_KEYS_DIR: '/run/p9m-keys', EGRESS_NET: services.p9m.environment?.EGRESS_NET })
      expect(keys.entrypoint).toEqual(['node_modules/.bin/tsx', 'services/keys/run.ts'])
      expect([keys.image, keys.logging]).toEqual([services.p9m.image, services.p9m.logging])
      expect(keys.depends_on).toEqual({ 'p9m-web-data': { condition: 'service_completed_successfully' } })
      expect(services.p9m.depends_on?.['p9m-keys']).toEqual({ condition: 'service_started' })
    })
  })
  describe("p9m-gateway takes the connections to the sandboxes' TCP, SSH and Docker addresses (0.29.8)", () => {
    type Service = Record<string, unknown> & { volumes?: string[]; networks?: string[] | Record<string, unknown>; environment?: Record<string, string> }
    const doc = compose as unknown as { services: Record<string, Service>; volumes: Record<string, unknown>; networks: Record<string, { internal?: boolean }> }
    const { services } = doc, gateway = services['p9m-gateway']
    const on = (network: string) => Object.keys(services).filter(n => { const w = services[n].networks ?? []; return (Array.isArray(w) ? w : Object.keys(w)).includes(network) }).sort()

    it('a network with Traefik alone, and the one of the sandboxes; no port, no capability, a user of its own', () => {
      expect([gateway.networks, on('gateway-net'), doc.networks['gateway-net'].internal]).toEqual([{ 'gateway-net': { aliases: [GATEWAY_NAME] }, 'traefik-net': {} }, ['p9m-gateway', 'traefik'], true])
      expect(GATEWAY_NAME).toContain('.')
      expect([gateway.cap_drop, gateway.cap_add, gateway.security_opt, gateway.ports, gateway.labels]).toEqual([['ALL'], undefined, ['no-new-privileges:true'], undefined, undefined])
      expect([gateway.user, gateway.read_only, gateway.tmpfs, gateway.restart]).toEqual([`${GATEWAY_UID}:${GATEWAY_UID}`, true, ['/tmp'], 'unless-stopped'])
      expect([gateway.mem_limit, gateway.pids_limit]).toEqual(['512m', 100])
      expect([...Object.entries(services).filter(([n]) => n !== 'p9m-gateway').map(([, s]) => String(s.user)), ...Object.values(BESIDE_USERS)].filter(u => u.split(':').includes(String(GATEWAY_UID)))).toEqual([])
      expect(fs.readFileSync('Dockerfile', 'utf8')).toMatch(/adduser .*-u 10007 -G p9m-gateway p9m-gateway/)
    })
    it("it has nothing to give away: no setting of .env, no key, and two sockets that are for it alone", () => {
      expect(gateway.environment).toEqual({ HOME: '/tmp', P9M_GATEWAY_SOCKET: '/run/p9m-gateway/gateway.sock', P9M_LOGIN_GATEWAY_SOCKET: FOR_GATEWAY_SOCKET })
      expect(services['p9m-login'].environment?.P9M_LOGIN_GATEWAY_SOCKET).toBe(FOR_GATEWAY_SOCKET)
      expect(Object.keys(services).filter(n => (services[n].volumes ?? []).some(v => v.startsWith('p9m_login_gateway:'))).sort()).toEqual(['p9m-gateway', 'p9m-login', 'p9m-login-data'])
      expect(services.p9m.environment?.P9M_GATEWAY_SOCKET).toBe('/run/p9m-gateway/gateway.sock')
      expect(gateway.volumes).toEqual(['p9m_gateway:/run/p9m-gateway:ro', 'p9m_login_gateway:/run/p9m-login-gateway:ro'])
      expect((services.p9m as unknown as { depends_on: Record<string, unknown> }).depends_on['p9m-gateway']).toEqual({ condition: 'service_started' })
      expect(services.p9m.volumes).toContain('p9m_gateway:/run/p9m-gateway')
      expect(Object.keys(services).filter(n => (services[n].volumes ?? []).some(v => v.startsWith('p9m_gateway:'))).sort()).toEqual(['p9m', 'p9m-gateway', 'p9m-web-data'])
      expect([gateway.image, gateway.logging]).toEqual([services.p9m.image, services.p9m.logging])
      expect(gateway.entrypoint).toEqual(['node_modules/.bin/tsx', 'services/gateway/run.ts'])
      expect(gateway.depends_on).toEqual({ 'p9m-web-data': { condition: 'service_completed_successfully' }, 'p9m-login-data': { condition: 'service_completed_successfully' } })
    })
    it('the web takes none of those connections itself', () => {
      expect(fs.readFileSync('server.ts', 'utf8')).not.toContain('startTcpGateway')
      expect(fs.readFileSync('docker-compose.yml', 'utf8')).not.toContain('4443')
    })
  })
  describe('p9m-login holds what makes a sign-in (0.26.0)', () => {
    type Service = { image?: string; user?: string; volumes?: string[]; networks?: string[] | Record<string, unknown>; network_mode?: string; ports?: string[]; labels?: unknown
      read_only?: boolean; cap_drop?: string[]; cap_add?: string[]; security_opt?: string[]; tmpfs?: string[]; entrypoint?: string[]; environment?: Record<string, string>
      depends_on?: Record<string, { condition?: string }>; healthcheck?: { test?: string[]; interval?: string }; restart?: string; logging?: { options?: Record<string, string> } }
    const doc = compose as unknown as { services: Record<string, Service>; volumes: Record<string, unknown>; networks: Record<string, unknown> }
    const services = doc.services
    const web = services.p9m, ex = services['p9m-executor'], lg = services['p9m-login'], once = services['p9m-login-data']
    const mounting = (prefix: string) => Object.keys(services).filter(n => (services[n].volumes ?? []).some(v => v.startsWith(prefix))).sort()
    const SECRETS = ['ADMIN_PASSWORD', 'SESSION_SECRET', 'OIDC_CLIENT_SECRET']

    it("no secret in the web's environment", () => {
      for (const k of [...SECRETS, 'ADMIN_TOKEN', 'ADMIN_LOGIN', 'SESSION_IDLE_TIMEOUT', 'OIDC_CLIENT_ID']) expect(web.environment, k).not.toHaveProperty(k)
      for (const k of [...SECRETS, 'ADMIN_TOKEN']) expect(Object.keys(services).filter(n => k in (services[n].environment ?? {})), k).toEqual(['p9m-login'])
    })
    it('no other compose file of the repository gives one to anybody', () => {
      const files = ['docker-compose.dev.yml', ...fs.readdirSync('tests/compose').filter(f => f.endsWith('.yml')).map(f => `tests/compose/${f}`)]
      expect(files.length).toBeGreaterThan(1)
      for (const f of files) {
        const text = fs.readFileSync(f, 'utf8')
        for (const k of [...SECRETS, 'ADMIN_TOKEN', 'WEB_USER', 'env_file']) expect(text, `${f}: ${k}`).not.toContain(k)
      }
      expect(Object.values(services).filter(s => 'env_file' in s)).toEqual([])
    })
    it("the scripts' socket and the key are mounted in p9m-login, its one-shot and p9m-executor only", () => {
      for (const v of ['p9m_login_scripts', 'p9m_login_key']) expect(mounting(`${v}:`), v).toEqual(['p9m-executor', 'p9m-login', 'p9m-login-data'])
      expect(ex.volumes).toEqual(expect.arrayContaining(['p9m_login_scripts:/run/p9m-login-scripts:ro', 'p9m_login_key:/run/p9m-login-key:ro']))
      expect(ex.environment?.P9M_LOGIN_KEY).toBe('/run/p9m-login-key/public.pem')
      // Its sandboxes start and stop without the login service
      expect(Object.keys(ex.depends_on ?? {}).filter(d => d.startsWith('p9m-login'))).toEqual([])
      expect(mounting('p9m_login:')).toEqual(['p9m', 'p9m-login', 'p9m-login-data'])
      expect(Object.keys(doc.volumes)).toEqual(expect.arrayContaining(['p9m_login', 'p9m_login_scripts', 'p9m_login_key']))
    })
    it('only p9m-login is on login-net; it is on no other network and has no port', () => {
      expect(lg.networks).toEqual(['login-net'])
      expect(Object.keys(services).filter(n => { const w = services[n].networks ?? []; return (Array.isArray(w) ? w : Object.keys(w)).includes('login-net') })).toEqual(['p9m-login'])
      expect([lg.ports, lg.labels, lg.network_mode]).toEqual([undefined, undefined, undefined])
      expect(doc.networks['login-net']).toEqual({ name: 'login-net' })
    })
    it('an empty tmpfs hides data/login from the web', () => {
      expect(web.tmpfs).toContain('/app/data/login')
      expect((web.volumes ?? []).filter(v => v.includes('data/login'))).toEqual([])
      // Nor does any other service that has data/, but the one-shots which start before it and end
      const seeing = Object.keys(services).filter(n => (services[n].volumes ?? []).some(v => v.startsWith('./data:') && !(services[n].tmpfs ?? []).includes(`${v.split(':')[1]}/login`)))
      expect(seeing.sort()).toEqual(['p9m-executor-data', 'p9m-login-data', 'p9m-web-data'])
      // The folder a tmpfs is put over is there by then: the registry starts after the web, the web after the one-shot that makes it
      expect((services.registry as { depends_on?: Record<string, { condition?: string }> }).depends_on?.p9m?.condition).toBe('service_healthy')
      // The login service itself sees that folder and no more of data/
      expect(lg.volumes!.filter(v => v.startsWith('./'))).toEqual(['./data/login:/app/data/login'])
    })
    it("the web starts with p9m-login started, not healthy; p9m_login is mounted :ro in it; p9m-login's log is rotated", () => {
      expect(web.depends_on?.['p9m-login']).toEqual({ condition: 'service_started' })
      expect(web.depends_on?.['p9m-login-data']).toEqual({ condition: 'service_completed_successfully' })
      expect(web.volumes).toContain('p9m_login:/run/p9m-login:ro')
      expect(web.environment?.P9M_LOGIN_SOCKET).toBe('/run/p9m-login/login.sock')
      for (const s of [lg, once]) expect(s.logging?.options).toMatchObject({ 'max-size': expect.any(String), 'max-file': expect.any(String) })
    })
    it('p9m-login has no capability, a read-only root and user 10002:10002', () => {
      expect([lg.user, lg.read_only, lg.cap_drop, lg.cap_add, lg.security_opt, lg.tmpfs]).toEqual(['10002:10002', true, ['ALL'], undefined, ['no-new-privileges:true'], ['/tmp']])
      expect(lg.image).toBe(web.image)
      expect(lg.entrypoint).toEqual(['node_modules/.bin/tsx', 'services/login/run.ts'])
      expect(lg.volumes!.slice(1)).toEqual(['p9m_login:/run/p9m-login', 'p9m_login_scripts:/run/p9m-login-scripts', 'p9m_login_key:/run/p9m-login-key', 'p9m_login_invites:/run/p9m-login-invites', 'p9m_login_gateway:/run/p9m-login-gateway'])
      expect(lg.healthcheck?.test).toEqual(['CMD', 'node', 'services/dockerFilter/check.cjs', '/run/p9m-login/login.sock'])
      // As the other two (above)
      expect(lg.healthcheck).toMatchObject({ interval: '10s', retries: 6, start_period: '60s' })
      expect(lg.healthcheck).not.toHaveProperty('start_interval')
      expect(lg.depends_on).toEqual({ 'p9m-login-data': { condition: 'service_completed_successfully' } })
      expect(lg.restart).toBe('unless-stopped')
      expect(lg.environment?.ADMIN_TOKEN).toMatch(/^\$\{ADMIN_TOKEN:\?/)
    })
    it('its one-shot: no network, only the capabilities for its files, data/ and the three volumes where p9m-login has them', () => {
      expect(once.image).toBe(web.image)
      expect(once.entrypoint).toEqual(['node_modules/.bin/tsx', 'services/login/moveData.ts'])
      expect(once.volumes).toEqual(['./data:/app/data', ...lg.volumes!.slice(1)])
      expect(once.environment).toEqual({ P9M_COMPOSE: '0.27', WEB_USER: '${WEB_USER:-}' })
      expect(Object.keys((once as { depends_on?: object }).depends_on ?? {})).toEqual(['p9m-executor-data', 'p9m-engine'])
      expect([once.network_mode, once.read_only, once.restart, once.user, once.tmpfs]).toEqual(['none', true, 'no', '0:0', ['/tmp']])
      // SETUID, SETGID: it tries the folder as p9m-login's user, where that cannot be told by its owner (services/login/data.ts)
      expect([once.cap_drop, once.cap_add, once.security_opt]).toEqual([['ALL'], ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETUID', 'SETGID'], ['no-new-privileges:true']])
    })
    it('the image has a name for both users; the development file builds each service of the release image', () => {
      expect(fs.readFileSync('Dockerfile', 'utf8')).toMatch(/-u 10001 [\s\S]*-u 10002 /)
      const dev = yaml.load(fs.readFileSync('docker-compose.dev.yml', 'utf8')) as { services: Record<string, { build?: string }> }
      expect(Object.keys(services).filter(n => services[n].image === web.image && dev.services[n]?.build !== '.')).toEqual([])
      const n = Object.values(services).filter(s => s.image === web.image).length
      expect(fs.readFileSync('scripts/check-release-version.sh', 'utf8')).toContain(`[ "$n" = ${n} ]`)
    })
  })
})

describe('nobody is root by leaving it out', () => {
  type Users = { services: Record<string, { image?: string; user?: string; cap_drop?: string[]; cap_add?: string[]; privileged?: boolean }> }
  const read = (f: string) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')
  const users = (f: string) => (yaml.load(read(f).replace(/!(override|reset)\b/g, '')) as Users).services
  /** Who a container of the image is when nobody says it: the last USER of its last stage; none is root */
  const defaultUser = (dockerfile: string) => {
    const last = read(dockerfile).split(/^FROM /im).at(-1)!
    return [...last.matchAll(/^USER\s+(\S+)/gim)].at(-1)?.[1] ?? '0:0'
  }
  // By number: Kubernetes, scanners and a reader of `docker inspect` cannot look a name up in the image
  it.each(['Dockerfile', 'images/gvisor/Dockerfile'])('%s ends with a user that is not root', f => {
    expect(defaultUser(f)).toMatch(/^[1-9]\d*:[1-9]\d*$/)
  })
  it("the main image's is the web's", () => expect(defaultUser('Dockerfile')).toBe(users('docker-compose.yml').p9m.user))
  it('each service on the main image names its user; those that are root are these, and a new one is a decision', () => {
    const all = users('docker-compose.yml'), own = Object.entries(all).filter(([, s]) => s.image === all.p9m.image)
    expect(own.length).toBeGreaterThan(9)
    expect(own.filter(([, s]) => !/^\d+:\d+$/.test(s.user ?? '')).map(([n]) => n)).toEqual([])
    expect(own.filter(([, s]) => /^0:|:0$/.test(s.user!)).map(([n]) => n).sort()).toEqual(['docker-filter', 'p9m-executor', 'p9m-executor-data', 'p9m-init', 'p9m-login-data', 'p9m-quota', 'p9m-web-data'])
    // Without root there is nothing a capability could be for
    expect(own.filter(([, s]) => !/^0:/.test(s.user!) && s.cap_add).map(([n]) => n)).toEqual([])
    // None has the capabilities Docker gives by itself, nor a way to more
    for (const [n, s] of own as [string, { cap_drop?: unknown; security_opt?: unknown; privileged?: unknown }][]) expect([s.cap_drop, s.security_opt, s.privileged], n).toEqual([['ALL'], ['no-new-privileges:true'], undefined])
    // Into dynamic/, which is the web's
    expect(all['p9m-init'].cap_add).toEqual(['DAC_OVERRIDE'])
  })
  it('a compose file beside it that brings a service on one of our images: root only by name', () => {
    const more = ['docker-compose.desktop.yml', 'docker-compose.dev.yml', ...fs.readdirSync('tests/compose').filter(f => f.endsWith('.yml')).map(f => `tests/compose/${f}`)]
    const root = more.flatMap(f => Object.entries(users(f) ?? {}).filter(([, s]) => /csakaszamok\/p9m(-gvisor)?:/.test(s.image ?? '') && /^0(:|$)/.test(s.user ?? '')).map(([n]) => `${f} ${n}`))
    expect(root).toEqual(['docker-compose.desktop.yml p9m-gvisor'])
  })
})

describe('docker-compose.desktop.yml', () => {
  it('adds one service, which nothing can talk to, and tells the executor', () => {
    const d = yaml.load(fs.readFileSync('docker-compose.desktop.yml', 'utf8')) as any, s = d.services['p9m-gvisor']
    expect(Object.keys(d.services).sort()).toEqual(['docker-filter', 'p9m-executor', 'p9m-gvisor', 'p9m-quota'])
    // No project quotas there: a profile nobody turns on
    expect([d.services['p9m-quota'], d.services['docker-filter']]).toEqual([{ profiles: ['linux-server'] }, { environment: { DISK_QUOTA: 'off' } }])
    expect(d.services['p9m-executor']).toEqual({ environment: { P9M_GVISOR_SERVICE: 'on' } })
    expect(s).toMatchObject({ user: '0:0', pid: 'host', network_mode: 'none', restart: 'unless-stopped', volumes: ['p9m_gvisor:/gvisor'] })
    // Root, but not privileged: one capability, to reach dockerd's files under /proc/<pid>/root
    expect([s.privileged, s.cap_drop, s.cap_add, s.security_opt, s.read_only, s.tmpfs]).toEqual([undefined, ['ALL'], ['SYS_PTRACE'], ['no-new-privileges:true'], true, ['/run']])
    expect(s.ports ?? s.environment ?? s.env_file).toBeUndefined()
    expect(s.image).toBe(`ghcr.io/csakaszamok/p9m-gvisor:${fs.readFileSync('images/gvisor/VERSION', 'utf8').trim()}`)
    expect(d.volumes).toEqual({ p9m_gvisor: { name: 'p9m_gvisor' } })
  })
  it('the main compose file has nothing of it', () => expect(fs.readFileSync('docker-compose.yml', 'utf8')).not.toMatch(/p9m-gvisor|P9M_GVISOR/))
})

/** What a local install runs on Docker Desktop: the last file takes the ports to this computer only */
describe('docker-compose.local.yml', () => {
  const root = path.join(__dirname, '..')
  const hasCompose = (() => { try { execFileSync('docker', ['compose', 'version'], { stdio: 'pipe' }); return true } catch { return false } })()
  it.skipIf(!hasCompose)('Traefik publishes its two ports on 127.0.0.1 and nothing else', () => {
    const files = ['docker-compose.yml', 'docker-compose.desktop.yml', 'docker-compose.local.yml']
    // --env-file: no .env of a checkout in use
    const config = JSON.parse(execFileSync('docker', ['compose', '--env-file', '.env.example', ...files.flatMap(f => ['-f', f]), 'config', '--format', 'json'],
      { cwd: root, encoding: 'utf8', env: { ...process.env, HTTP_PORT: '8080', HTTPS_PORT: '8443' } })) as { services: { traefik: { ports: { host_ip?: string; published: string; target: number }[] } } }
    expect(config.services.traefik.ports.map(p => `${p.host_ip}:${p.published}:${p.target}`)).toEqual(['127.0.0.1:8080:8080', '127.0.0.1:8443:8443'])
  }, 30_000)
})
