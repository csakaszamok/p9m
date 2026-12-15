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
  it('passes the backup settings to Purgatorium, with the credentials folder read-only', () => {
    const p9m = compose.services.p9m as { environment?: Record<string, string>; volumes?: string[] }
    const env = p9m.environment ?? {}
    expect(env.BACKUP_REPOSITORY).toBe('${BACKUP_REPOSITORY:-}')
    expect(env.BACKUP_PASSWORD).toBe('${BACKUP_PASSWORD:-}')
    expect(env.BACKUP_MIN_INTERVAL).toBe('${BACKUP_MIN_INTERVAL:-24h}')
    expect(env.BACKUP_KEEP).toBe('${BACKUP_KEEP:-7}')
    expect(env.BACKUP_KEEP_DELETED).toBe('${BACKUP_KEEP_DELETED:-30d}')
    expect(env.BACKUP_MAX_STOP).toBe('${BACKUP_MAX_STOP:-30m}')
    expect(p9m.volumes).toContain('./backup:/app/backup:ro')
  })
  // An older docker-compose.yml without them gets the same defaults: services/audit reads them so
  it('passes the audit log settings to Purgatorium, and to no other service', () => {
    const env = compose.services.p9m.environment ?? {}
    expect(env.AUDIT_LOG).toBe('${AUDIT_LOG:-on}')
    expect(env.AUDIT_KEEP).toBe('${AUDIT_KEEP:-365d}')
    expect(env.AUDIT_SYSLOG).toBe('${AUDIT_SYSLOG:-}')
    const others = Object.entries(compose.services).filter(([name]) => name !== 'p9m')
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
        '/run/docker-filter/traefik/docker.sock', '/run/docker-filter/sablier/docker.sock', '/run/docker-filter/p9m/docker.sock'])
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
    // Over /run, where /var/run points: the socket is where every Docker client in the image looks for it, so no
    // call site changes, and an older image works with this file
    it("Purgatorium gets the filter's socket where the host's was: its own volume over /run, read-only", () => {
      expect(mounting('docker_filter_p9m:')).toEqual(['docker-filter', 'p9m'])
      expect(services['docker-filter'].volumes).toContain('docker_filter_p9m:/run/docker-filter/p9m')
      expect(services.p9m.volumes).toContain('docker_filter_p9m:/run:ro')
      expect(services.p9m.environment?.DOCKER_HOST).toBeUndefined()
      expect(Object.keys((compose as unknown as { volumes: Record<string, unknown> }).volumes)).toContain('docker_filter_p9m')
      expect(services.p9m.depends_on?.['docker-filter']?.condition).toBe('service_healthy')
    })
    it('the filter sees the sandboxes folder read-only (whose a container is, and no symlink in a bind), and no other folder of the host', () => {
      expect(services['docker-filter'].volumes).toEqual(['/var/run/docker.sock:/var/run/docker.sock',
        'docker_filter_traefik:/run/docker-filter/traefik', 'docker_filter_sablier:/run/docker-filter/sablier',
        'docker_filter_p9m:/run/docker-filter/p9m', './opt/sandboxes:/opt/sandboxes:ro'])
    })
    it('the filter is told what Purgatorium is told about the folders it may mount, and DOCKER_RULES (both hear it: Purgatorium warns when it is not enforce)', () => {
      const f = services['docker-filter'].environment ?? {}
      expect(f.DOCKER_RULES).toBe('${DOCKER_RULES:-enforce}')
      expect(services.p9m.environment?.DOCKER_RULES).toBe(f.DOCKER_RULES)
      for (const key of ['HOST_MOUNT_ROOTS', 'BACKUP_REPOSITORY', 'SANDBOX_SUBNET_POOL', 'HOST_SANDBOXES_DIR']) {
        expect(f[key], key).toBe(services.p9m.environment?.[key])
      }
      // Nothing else of Purgatorium's settings: no token, no sign-in secret
      expect(Object.keys(f).sort()).toEqual(['BACKUP_REPOSITORY', 'DOCKER_RULES', 'HOST_MOUNT_ROOTS', 'HOST_SANDBOXES_DIR', 'SANDBOX_SUBNET_POOL'])
    })
  })
})
