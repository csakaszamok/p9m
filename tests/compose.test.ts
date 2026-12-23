import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import yaml from 'js-yaml'

const compose = yaml.load(fs.readFileSync(path.join(__dirname, '..', 'docker-compose.yml'), 'utf8')) as {
  services: Record<string, { environment?: Record<string, string>; command?: string[] }>
}

describe('docker-compose.yml', () => {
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
    expect(p9m.environment?.PUBLIC_URL).toBe(`\${PUBLIC_URL:-http://${ui}}`)
    // USER_HOST (the users' address): sbx.<HOST_DOMAIN> when empty
    const user = '${USER_HOST:-sbx.${HOST_DOMAIN:-lvh.me}}'
    expect(p9m.environment?.USER_HOST).toBe(user)
    expect(p9m.labels?.['traefik.http.routers.p9m.rule']).toBe(`Host(\`${ui}\`) || Host(\`${user}\`)`)
    const traefik = compose.services.traefik as unknown as { networks: Record<string, { aliases?: string[] } | null> }
    expect(traefik.networks['traefik-net']?.aliases).toEqual(expect.arrayContaining([ui, user]))
  })
  it('the TCP and Docker addresses are under APPS_DOMAIN, HOST_DOMAIN when it is empty', () => {
    const p9m = compose.services.p9m as { environment?: Record<string, string>; labels?: Record<string, string> }
    expect(p9m.environment?.APPS_DOMAIN).toBe('${APPS_DOMAIN:-}')
    expect(p9m.labels?.['traefik.tcp.routers.p9m-tcp.rule']).toBe('HostSNIRegexp(`^[a-z0-9-]+-(tcp|docker)[.]${APPS_DOMAIN:-${HOST_DOMAIN:-lvh.me}}$$`)')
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
    it("only the executor gets Purgatorium's filter socket, read-only, pointed at by DOCKER_HOST; it starts after the filter is healthy", () => {
      expect(mounting('docker_filter_executor:')).toEqual(['docker-filter', 'p9m-executor'])
      expect(services['docker-filter'].volumes).toContain('docker_filter_executor:/run/docker-filter/executor')
      expect(services['p9m-executor'].volumes).toContain('docker_filter_executor:/run/docker-filter:ro')
      expect(services['p9m-executor'].environment?.DOCKER_HOST).toBe('unix:///run/docker-filter/docker.sock')
      expect(services['p9m-executor'].depends_on?.['docker-filter']?.condition).toBe('service_healthy')
      const volumes = Object.keys((compose as unknown as { volumes: Record<string, unknown> }).volumes)
      expect(volumes).toEqual(expect.arrayContaining(['docker_filter_executor', 'p9m_executor']))
      expect(volumes).not.toContain('docker_filter_p9m')
    })
    it('the filter sees the sandboxes folder read-only (whose a container is, and no symlink in a bind), and no other folder of the host', () => {
      expect(services['docker-filter'].volumes).toEqual(['/var/run/docker.sock:/var/run/docker.sock',
        'docker_filter_traefik:/run/docker-filter/traefik', 'docker_filter_sablier:/run/docker-filter/sablier',
        'docker_filter_executor:/run/docker-filter/executor', './opt/sandboxes:/opt/sandboxes:ro'])
    })
    it('the filter is told what the executor is told about the folders it may mount, and DOCKER_RULES (both hear it: the executor warns when it is not enforce)', () => {
      const f = services['docker-filter'].environment ?? {}
      expect(f.DOCKER_RULES).toBe('${DOCKER_RULES:-enforce}')
      expect(services['p9m-executor'].environment?.DOCKER_RULES).toBe(f.DOCKER_RULES)
      for (const key of ['HOST_MOUNT_ROOTS', 'BACKUP_REPOSITORY', 'SANDBOX_SUBNET_POOL', 'HOST_SANDBOXES_DIR']) {
        expect(f[key], key).toBe(services['p9m-executor'].environment?.[key])
      }
      // Nothing else of Purgatorium's settings: no token, no sign-in secret
      expect(Object.keys(f).sort()).toEqual(['BACKUP_REPOSITORY', 'DOCKER_RULES', 'HOST_MOUNT_ROOTS', 'HOST_SANDBOXES_DIR', 'SANDBOX_SUBNET_POOL'])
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
    it('the web, root or not: a read-only root with /tmp, all capabilities dropped but two, no new privileges', () => {
      expect(web.user).toBe('${WEB_USER:-0:0}')
      // Not set in what setup.sh makes .env from: a new server follows the default when a later release changes it
      expect(fs.readFileSync('.env.example', 'utf8')).toMatch(/^# WEB_USER=10001:10001$/m)
      expect(fs.readFileSync('.env.example', 'utf8')).not.toMatch(/^WEB_USER=/m)
      expect([web.read_only, web.tmpfs]).toEqual([true, ['/tmp']])
      expect(web.cap_drop).toEqual(['ALL'])
      expect(web.cap_add).toEqual(['DAC_OVERRIDE', 'NET_BIND_SERVICE'])
      expect(web.security_opt).toEqual(['no-new-privileges:true'])
      expect(web.environment).toMatchObject({ HOME: '/tmp', PM2_HOME: '/tmp/.pm2' })
    })
    it("its files are given to it by a one-shot before each start, which never writes the executor's", () => {
      const once = services['p9m-web-data']
      expect(once.image).toBe(web.image)
      expect(once.entrypoint).toEqual(['node_modules/.bin/tsx', 'services/webDataRun.ts'])
      expect(once.volumes).toEqual(['./data:/app/data', './data/executor:/app/data/executor:ro', './dynamic:/app/traefik-dynamic', 'p9m_web:/run/p9m-web', './certs:/app/certs:ro', 'p9m_certs:/run/p9m-certs'])
      expect(once.environment).toEqual({ WEB_USER: '${WEB_USER:-0:0}' })
      expect([once.network_mode, once.read_only, once.restart, once.user]).toEqual(['none', true, 'no', undefined])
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
      expect(once.volumes).toEqual(['./data:/app/legacy-data:ro', './data/executor:/app/data/executor'])
      expect(once.environment).toEqual({ LEGACY_DATA_DIR: '/app/legacy-data' })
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
    it('what both have, they have alike', () => {
      const w = web.environment ?? {}, e = ex.environment ?? {}
      for (const k of Object.keys(e).filter(k => k in w)) expect(e[k], k).toBe(w[k])
    })
  })
})
