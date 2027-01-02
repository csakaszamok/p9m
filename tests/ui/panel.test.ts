import { describe, it, expect } from 'vitest'
import { createRequire } from 'module'
const P = createRequire(import.meta.url)('../../ui/panel.js')

describe('a runtime in the New dialog\'s picker', () => {
  it('says that it is beta, and why it cannot run here', () => {
    expect(P.runtimeOption({ name: 'sysbox', beta: false, description: 'd', missing: null })).toBe('sysbox — d')
    expect(P.runtimeOption({ name: 'kata', beta: true, description: 'd' })).toBe('kata (beta) — d')
    expect(P.runtimeOption({ name: 'kata', beta: true, description: 'd', missing: 'x' })).toBe('kata (beta) — d (cannot run here: x)')
  })
  it('is plain text: the dialog escapes it', () => {
    expect(P.runtimeOption({ name: '<a>', description: '&' })).toBe('<a> — &')
  })
})

const ctx = { isAdmin: true, me: 'admin', shortName: (n: string) => n.replace(/^p9m-/, ''), tab: 'apps', protocol: 'https:', now: Date.parse('2026-10-04T15:00:00Z') }
const running = {
  name: 'p9m-shop', owner: 'admin', status: 'running', runtime: 'dind', template: 'starter', created_at: '2026-10-04 13:02:34.871 +0000 UTC',
  idle_timeout: '30m', deep_sleep_after: '7d', stops_at: '2026-10-04T15:29:56Z',
  tunnel_urls: ['shop-inner-web-port8080.lvh.me', 'shop-inner-web-port80.lvh.me', 'shop-portainer.lvh.me'],
  apps: [
    { url: 'shop-inner-web-port8080.lvh.me', port: 8080, service: 'web', answers: false },
    { url: 'shop-inner-web-port80.lvh.me', port: 80, service: 'web2', answers: true },
    { url: 'shop-portainer.lvh.me', port: 9000, service: 'portainer', answers: true },
  ],
  tcp_addresses: [
    { address: 'shop-inner-web-port80-tcp.lvh.me:443', port: 80 },
    { address: 'shop-inner-web-port8080-tcp.lvh.me:443', port: 8080 },
    { address: 'shop-inner-db-port5432-tcp.lvh.me:443', port: 5432, user: 'postgres' },
  ],
  ssh: { address: 'shop-shell-tcp.lvh.me:443', user: 'root', keys: 1, generated_key: true },
  extras: { portainer_url: 'https://shop-portainer.lvh.me', portainer_password: 'pw<1>' },
  limits: { cpus: 2, memory: 4 * 1024 ** 3 }, usage: { cpu: 0.5, memory: 1024 ** 3, memory_limit: 4 * 1024 ** 3 },
}
const panelOf = (html: string, tab: string) => {
  const m = new RegExp(`<div role="tabpanel"[^>]*data-tabpanel="${tab}"[^>]*>([\\s\\S]*?)</div><!--/${tab}-->`).exec(html)
  if (!m) throw new Error(`no tabpanel ${tab}`)
  return m[1]
}

describe('appRows', () => {
  it('puts each link with its own -tcp address (whole first label), the rest in rows of their own', () => {
    expect(P.appRows(running)).toEqual([
      { service: 'web', url: 'shop-inner-web-port8080.lvh.me', answers: false, tcp: { address: 'shop-inner-web-port8080-tcp.lvh.me:443', port: 8080 } },
      { service: 'web2', url: 'shop-inner-web-port80.lvh.me', answers: true, tcp: { address: 'shop-inner-web-port80-tcp.lvh.me:443', port: 80 } },
      { service: 'portainer', url: 'shop-portainer.lvh.me', answers: true, tcp: null },
      { service: 'shop-inner-db-port5432', url: null, answers: null, tcp: { address: 'shop-inner-db-port5432-tcp.lvh.me:443', port: 5432, user: 'postgres' } },
    ])
  })
})

describe('appRows names', () => {
  // Three compose projects, each with a service called web: the project tells them apart
  it('the same service in several projects: project / service; a name of its own stays as it is', () => {
    const s = {
      tunnel_urls: ['zp-first-first-web-1-port8082.lvh.me', 'zp-hello-hello-web-1-port8080.lvh.me', 'zp-inner-http-echo-port5678.lvh.me'],
      apps: [
        { url: 'zp-first-first-web-1-port8082.lvh.me', port: 8082, service: 'web', project: 'first', answers: true },
        { url: 'zp-hello-hello-web-1-port8080.lvh.me', port: 8080, service: 'web', project: 'hello', answers: true },
        { url: 'zp-inner-http-echo-port5678.lvh.me', port: 5678, service: 'http-echo', project: 'inner', answers: true },
      ],
    }
    expect(P.appRows(s).map((r: { service: string }) => r.service)).toEqual(['first / web', 'hello / web', 'http-echo'])
  })
})

describe('renderPanel', () => {
  it('a running sandbox: header buttons, sleep line with Reset, four tabs, Apps open', () => {
    const html = P.renderPanel(running, ctx)
    expect(html).toContain('data-act="terminal"')
    expect(html).toContain('data-act="stop"')
    expect(html).toContain('data-act="keep-awake"')
    expect(html).toMatch(/Sleeps in <span data-until=/)
    expect(html).toContain('role="tablist"')
    for (const [, label] of P.TABS) expect(html).toContain(`>${label}</button>`)
    expect(html).toMatch(/role="tab"[^>]*aria-selected="true"[^>]*data-tab="apps"/)
    expect(html).toMatch(/data-tabpanel="access"[^>]*hidden/)
  })

  it('Apps: ✓ and ⚠ marks, the tip once, TCP with copy and Connect…', () => {
    const apps = panelOf(P.renderPanel(running, ctx), 'apps')
    expect(apps).toContain('⚠')
    expect(apps).toContain('✓')
    expect(apps).toContain('⚠ web is not answering — does it listen on 0.0.0.0 (not 127.0.0.1) inside its container?')
    expect(apps).toContain('data-copy-text="shop-inner-db-port5432-tcp.lvh.me:443"')
    expect(apps).toContain('data-connect="shop-inner-db-port5432-tcp.lvh.me:443"')
    expect(apps).toContain('data-user="postgres"')
  })

  it('Apps: several not answering, and the empty state', () => {
    const two = { ...running, apps: running.apps.map(a => ({ ...a, answers: false })) }
    expect(panelOf(P.renderPanel(two, ctx), 'apps')).toContain('⚠ web, web2, portainer are not answering — do they listen on 0.0.0.0 (not 127.0.0.1) inside their containers?')
    const none = { ...running, tunnel_urls: [], apps: [], tcp_addresses: [] }
    expect(panelOf(P.renderPanel(none, ctx), 'apps')).toContain('No apps yet — publish a port on all interfaces (e.g. 8080:8080) to get a link.')
  })

  // A busy server: the sandbox did not answer, so the apps are the ones it had last time, and the user is told
  it('Apps: a warning over the apps it had last time when the sandbox did not answer just now', () => {
    const apps = panelOf(P.renderPanel({ ...running, apps_stale: true }, ctx), 'apps')
    expect(apps).toContain('⚠ Could not see its apps just now (the server is busy): these are the apps it had last time.')
    expect(apps).toContain('shop-inner-web-port8080.lvh.me')
    const none = { ...running, apps_stale: true, tunnel_urls: [], apps: [], tcp_addresses: [] }
    const empty = panelOf(P.renderPanel(none, ctx), 'apps')
    expect(empty).toContain('⚠ Could not see its apps just now (the server is busy).')
    expect(empty).not.toContain('No apps yet')
    expect(panelOf(P.renderPanel(running, ctx), 'apps')).not.toContain('Could not see its apps')
  })

  // Just woken, its tunnel and apps are on their way: an hourglass, the ⚠ only once it should have answered
  it('Apps: an hourglass, not a warning, while the sandbox has just started', () => {
    const apps = panelOf(P.renderPanel({ ...running, starting: true }, ctx), 'apps')
    expect(apps).toContain('⏳')
    expect(apps).not.toContain('⚠')
    expect(apps).not.toContain('is not answering')
    expect(apps).toContain('✓')
    const stale = panelOf(P.renderPanel({ ...running, starting: true, apps_stale: true }, ctx), 'apps')
    expect(stale).toContain('⏳ Docker is starting in the sandbox: its apps show up in a moment: these are the apps it had last time.')
    expect(panelOf(P.renderPanel({ ...running, starting: true, apps_stale: true }, { ...ctx, docker: false }), 'apps')).toContain('⏳ Starting: its apps show up in a moment')
    expect(stale).not.toContain('Could not see its apps')
  })

  it('Access: SSH, Portainer with a hidden password, token for the owner only', () => {
    const access = panelOf(P.renderPanel(running, ctx), 'access')
    expect(access).toContain('shop-shell-tcp.lvh.me:443')
    expect(access).toContain('Download key')
    expect(access).toContain('href="/auth/app/start?rd=https%3A%2F%2Fshop-portainer.lvh.me%2F"')
    expect(access).toContain('<code data-secret hidden>pw&lt;1&gt;</code>')
    expect(access).toContain('data-act="token"')
    expect(panelOf(P.renderPanel(running, { ...ctx, me: 'bob' }), 'access')).not.toContain('data-act="token"')
  })

  it('Resources: now and limit with meters; Settings: owner, created, sleep, danger zone', () => {
    const html = P.renderPanel(running, ctx)
    const res = panelOf(html, 'resources')
    expect(res).toContain('data-resources')
    expect(res).toContain('0.50')
    expect(res).toContain('1 GB')
    expect(res).toContain('data-act="resources"')
    const set = panelOf(html, 'settings')
    expect(set).toContain('admin API')
    expect(set).toContain('dind · starter')
    expect(set).toContain('(1 h ago)')
    expect(set).toContain('data-act="sleep"')
    expect(set).toContain('data-act="compose"')
    expect(set).toContain('Danger zone')
    expect(set).toContain('data-act="deep-sleep"')
    expect(set).toContain('data-act="delete"')
    expect(panelOf(P.renderPanel(running, { ...ctx, isAdmin: false }), 'settings')).not.toContain('Owner')
  })

  it('asleep and deep sleep headers; a start error above the tabs', () => {
    const asleep = P.renderPanel({ ...running, status: 'exited', stops_at: null, deep_sleep_at: '2026-10-10T10:00:00Z', apps: running.apps.map(a => ({ ...a, port: null, answers: null })) }, ctx)
    expect(asleep).toContain('data-act="start"')
    expect(asleep).not.toContain('data-act="terminal"')
    expect(asleep).not.toContain('data-act="keep-awake"')
    // The header says only what matters now; when deep sleep comes is on the Details tab
    expect(asleep).toContain('<p class="panel-sub">Asleep · opening an app wakes it</p>')
    expect(panelOf(asleep, 'settings')).toMatch(/Deep sleep<\/td><td>in <span data-until=[^>]*>[^<]*<\/span>/)
    expect(panelOf(asleep, 'apps')).toContain('opening one wakes the sandbox')
    const deep = P.renderPanel({ ...running, status: 'deep_sleep' }, ctx)
    expect(deep).toContain('In deep sleep · opening an app or Wake rebuilds it')
    expect(deep).not.toContain('data-act="logs"')
    expect(panelOf(deep, 'settings')).not.toContain('data-act="deep-sleep"')
    const failed = P.renderPanel({ ...running, status: 'exited', start_error: 'boom <x>' }, ctx)
    expect(failed).toContain('class="error panel-error">boom &lt;x&gt;</p>')
    // It runs on, and says why it could not be made anew: on its page and in the list
    const kept = { ...running, not_moved: 'a disk <x>' }
    expect(P.renderPanel(kept, ctx)).toContain('class="error panel-error">a disk &lt;x&gt;</p>')
    expect(P.movedMark(kept)).toContain('title="a disk &lt;x&gt;"')
    expect(P.movedMark(running)).toBe('')
    expect(P.renderPanel({ ...running, idle_timeout: 'off' }, ctx)).toContain('Never sleeps')
  })

  it('opens the remembered tab, and Apps for an unknown one', () => {
    expect(P.renderPanel(running, { ...ctx, tab: 'settings' })).toMatch(/aria-selected="true"[^>]*data-tab="settings"/)
    expect(P.renderPanel(running, { ...ctx, tab: 'nope' })).toMatch(/aria-selected="true"[^>]*data-tab="apps"/)
  })

  it('escapes names, services and addresses everywhere', () => {
    const evil = { ...running, name: 'p9m-<b>', apps: [{ url: 'x.lvh.me', port: 1, service: '<script>', answers: false }], tunnel_urls: ['x.lvh.me'], tcp_addresses: [{ address: '"onmouseover=1', port: 1 }] }
    const html = P.renderPanel(evil, ctx)
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<b>')
    expect(html).not.toContain('"onmouseover')
  })
})

describe('review fixes', () => {
  // markBusy disables button[data-act] and button[data-connect]: every action in any tab must be such a button
  it('every action and connect control is a button', () => {
    const html = P.renderPanel({ ...running, ssh: { ...running.ssh, generated_key: false, keys: 0 } }, ctx)
    const tags = [...html.matchAll(/<(\w+)[^>]*\sdata-(?:act|connect)=/g)].map(m => m[1])
    expect(tags.length).toBeGreaterThan(10)
    expect(new Set(tags)).toEqual(new Set(['button']))
  })

  it('keeps the Portainer password when Portainer itself is private', () => {
    const access = panelOf(P.renderPanel({ ...running, tunnel_urls: running.tunnel_urls.filter(u => !u.includes('portainer')) }, ctx), 'access')
    expect(access).toContain('<code data-secret hidden>pw&lt;1&gt;</code>')
    expect(access).not.toContain('shop-portainer.lvh.me ↗')
  })

  it('a sandbox that failed to start is not said to wake on a visit', () => {
    const failed = P.renderPanel({ ...running, status: 'exited', start_error: 'boom', deep_sleep_at: '2026-10-10T10:00:00Z' }, ctx)
    expect(failed).not.toContain('wakes it')
  })

  it('reads well before the idle countdown starts', () => {
    expect(P.renderPanel({ ...running, stops_at: null }, ctx)).toContain('The idle countdown has not started yet')
  })
})

describe('dates', () => {
  it('reads Docker\'s created_at and says how long ago', () => {
    expect(P.parseCreated('2026-10-04 13:02:34.871 +0000 UTC')?.toISOString()).toBe('2026-10-04T13:02:34.871Z')
    expect(P.parseCreated('2026-10-04T13:02:34Z')?.toISOString()).toBe('2026-10-04T13:02:34.000Z')
    expect(P.parseCreated('nonsense')).toBeNull()
    const now = Date.parse('2026-10-04T15:00:00Z')
    expect(P.relativeAge(new Date(now - 20_000), now)).toBe('just now')
    expect(P.relativeAge(new Date(now - 5 * 60_000), now)).toBe('5 min ago')
    expect(P.relativeAge(new Date(now - 2 * 3600_000), now)).toBe('2 h ago')
    expect(P.relativeAge(new Date(now - 3 * 86400_000), now)).toBe('3 d ago')
  })
})

describe('agent access in the panel', () => {
  it('Access shows the Docker address and its state, with Enable or Export/Rotate', () => {
    const ready = panelOf(P.renderPanel({ ...running, docker_access: { host: 'shop-docker.lvh.me', state: 'ready' } }, ctx), 'access')
    expect(ready).toContain('shop-docker.lvh.me:443')
    expect(ready).toContain('data-act="export"')
    expect(ready).toContain('data-act="rotate-docker-keys"')
    const old = panelOf(P.renderPanel({ ...running, docker_access: { host: 'shop-docker.lvh.me', state: 'needs-certs' } }, ctx), 'access')
    expect(old).toContain('data-act="enable-docker"')
    expect(old).toContain('data-act="export"') // export works before Docker access too (without the keys)
    // only the owner exports (the new token is theirs)
    expect(panelOf(P.renderPanel({ ...running, docker_access: { host: 'x', state: 'ready' } }, { ...ctx, me: 'bob', isAdmin: false }), 'access')).not.toContain('data-act="export"')
  })

  it('Access where a client certificate opens its Docker: that, and no keys to enable or rotate', () => {
    const html = panelOf(P.renderPanel({ ...running, docker_access: { host: 'shop-docker-tcp.lvh.me', state: 'ready', certificate: true } }, ctx), 'access')
    expect(html).toContain('shop-docker-tcp.lvh.me:443')
    expect(html).toContain('your client certificate</a>')
    expect(html).not.toMatch(/data-act="(rotate-docker-keys|enable-docker)"/)
    expect(html).toContain('data-act="export"')
  })

  it('Access says a sleeping sandbox must be woken before docker connects', () => {
    const hint = 'Asleep: a Docker connection does not wake it. Start it first (POST /sandboxes/p9m-shop/start).'
    expect(panelOf(P.renderPanel({ ...running, status: 'exited', docker_access: { host: 'x', state: 'ready', hint } }, ctx), 'access')).toContain('a Docker connection does not wake it')
    expect(panelOf(P.renderPanel({ ...running, docker_access: { host: 'x', state: 'ready' } }, ctx), 'access')).not.toContain('does not wake it')
  })

  it('a Registry tab: images, scan state, findings, delete', () => {
    expect(P.TABS.map(([id]: [string]) => id)).toEqual(['apps', 'containers', 'access', 'egress', 'keys', 'files', 'resources', 'registry', 'settings'])
    expect(panelOf(P.renderPanel(running, ctx), 'registry')).toContain('data-registry')
    const html = P.registryTable({ registry: 'registry.lvh.me', public_pull: true, repos: [{ repo: 'shop/todo', versions: [
      { digest: 'sha256:aaaaaaaaaaaaaaaa', state: 'clean', tags: ['1'], pushed_at: '2026-10-04T10:00:00Z', findings: [] },
      { digest: 'sha256:bbbbbbbbbbbbbbbb', state: 'flagged', tags: ['2'], pushed_at: '2026-10-04T11:00:00Z', findings: [{ file: 'app/.env', rule: 'env-file', sample: '' }] },
    ] }] })
    expect(html).toContain('registry.lvh.me/shop/todo:1')
    expect(html).toContain('clean')
    expect(html).toContain('flagged')
    expect(html).toContain('app/.env')
    expect(html).toContain('private — not pullable without a token')
    expect(html).toContain('data-delete-app="todo" data-delete-digest="sha256:bbbbbbbbbbbbbbbb"')
    expect(P.registryTable({ registry: 'r', public_pull: true, repos: [{ repo: 'shop/ok', versions: [{ digest: 'sha256:c', state: 'clean', tags: ['1'], pushed_at: 'x', findings: [] }] }] })).toContain('public — anyone can pull')
    const none = P.registryTable({ registry: 'r', public_pull: true, repos: [] }, 'shop')
    expect(none).toContain('No images yet')
    expect(none).toContain('docker push r/shop/&lt;app&gt;:1')
  })

  it('the Registry tab says how much of its limit its images take, and what to do when nothing more can be pushed', () => {
    const GB = 1024 ** 3
    const of = (usage: unknown, repos: unknown[] = [{ repo: 'shop/ok', versions: [] }]) => P.registryTable({ registry: 'r', public_pull: false, repos, usage }, 'shop')
    const u = (used: number, loose = 0, full: string | null = null, limit: number | null = 10 * GB) => ({ used: used * GB, loose: loose * GB, limit, full })
    expect(of(u(3.2))).toContain('Images: <span>3.2 GB of 10 GB</span></p>')
    expect(of(u(8))).toContain('<span class="warn">8 GB of 10 GB</span>')
    expect(of(u(9.6))).toContain('<span class="disk-full">9.6 GB of 10 GB</span>')
    expect(of(u(3, 1.5))).toContain('and 1.5 GB of deleted, replaced or unfinished ones are there until the weekly cleaning')
    expect(of(u(11, 0, 'images'))).toMatch(/class="disk-full">11 GB of 10 GB.*⚠ Nothing more can be pushed: delete versions/)
    expect(of(u(1, 19, 'loose'))).toMatch(/class="disk-full">1 GB of 10 GB.*⚠ Nothing more can be pushed until the weekly cleaning/)
    expect(of(u(3, 0, null, null))).toContain('Images: <span>3 GB</span></p>')
    // Not known, or nothing there
    for (const none of [of(null), of(undefined), of(u(0), [])]) expect(none).not.toContain('Images: ')
    expect(of(u(0, 2), [])).toMatch(/2 GB of deleted.*No images yet/)
  })

  it('escapes registry data', () => {
    const html = P.registryTable({ registry: 'r', public_pull: true, repos: [{ repo: 'shop/<x>', versions: [{ digest: 'sha256:"', state: 'flagged', tags: ['<t>'], pushed_at: 'x', findings: [{ file: '<f>', rule: 'r', sample: '<s>' }] }] }] })
    expect(html).not.toMatch(/<x>|<t>|<f>|<s>/)
  })
})

describe('Let your agent deploy: the same in both views', () => {
  it('on the Apps tab in Simple and Advanced, for the owner', () => {
    for (const c of [ctx, { ...ctx, simple: true }]) {
      expect(panelOf(P.renderPanel(running, c), 'apps')).toContain('data-act="export">Let your agent deploy…</button>')
      expect(panelOf(P.renderPanel(running, { ...c, me: 'bob', isAdmin: false }), 'apps')).not.toContain('data-act="export"')
    }
  })
  it('Advanced: also at the top of Access, whatever the Docker state; Copy as .env is in its window now', () => {
    for (const docker_access of [{ host: 'x', state: 'ready' }, { host: 'x', state: 'needs-certs' }, undefined]) {
      const access = panelOf(P.renderPanel({ ...running, docker_access }, ctx), 'access')
      expect(access).toContain('data-act="export">Let your agent deploy…</button>')
      expect(access.indexOf('data-act="export"')).toBeLessThan(access.indexOf('<table'))
      expect(access).not.toContain('data-act="copy-env"')
    }
    const other = panelOf(P.renderPanel({ ...running, docker_access: { host: 'x', state: 'ready' } }, { ...ctx, me: 'bob', isAdmin: false }), 'access')
    expect(other).not.toContain('data-act="export"')
  })
})

describe('resourcesTable: disk', () => {
  const G = 1024 ** 3
  const base = { status: 'running', limits: { cpus: 2, memory: 4 * G }, usage: { cpu: 0.5, memory: G, memory_limit: 4 * G } }
  it('shows the measured use against the limit', () => {
    const html = P.resourcesTable({ ...base, disk: { limit: 20 * G, used: 5 * G, measured_at: '2026-10-05T10:00:00Z', over: false } })
    expect(html).toContain('Disk')
    expect(html).toContain('5 GB')
    expect(html).toContain('20 GB')
    expect(html).not.toContain('Over its disk limit')
  })
  it('the total, with its parts on hover', () => {
    const M = 1024 ** 2
    const html = P.resourcesTable({ ...base, disk: { limit: 20 * G, used: 1100 * M, measured_at: '2026-10-05T10:00:00Z', over: false, parts: { docker_data: 100 * M, sandbox_root: 1000 * M }, paths: { sandbox_root: '/root' } } })
    expect(html).toContain('1.1 GB')
    expect(html).toContain('1.1 GB: inner Docker 100 MB, /root 1000 MB')
  })
  // A large one is measured only every few hours: how old the figure is stands beside it
  it('says when it was measured', () => {
    const disk = { limit: 20 * G, used: 5 * G, measured_at: new Date(Date.now() - 3 * 3600_000 - 1000).toISOString(), over: false }
    expect(P.resourcesTable({ ...base, disk })).toContain('5 GB <span class="muted">(measured 3 h ago)</span>')
    expect(P.resourcesTable({ ...base, disk: { ...disk, used: null, measured_at: null } })).not.toContain('(measured')
  })
  it('warns over the limit, also for an asleep sandbox; not measured yet is a dash', () => {
    const over = P.resourcesTable({ ...base, status: 'exited', disk: { limit: 20 * G, used: 30 * G, measured_at: '2026-10-05T10:00:00Z', over: true } })
    expect(over).toContain('Over its disk limit')
    expect(over).toContain('docker system prune')
    const none = P.resourcesTable({ ...base, disk: { limit: 20 * G, used: null, measured_at: null, over: false } })
    expect(none).toContain('not measured yet')
  })
  const hard = (used: number, more: object = {}) => ({ limit: 20 * G, used, parts: null, paths: {}, measured_at: '2026-12-29T10:00:00Z', over: false, hard: { held: 20 * G, files: 1200, files_held: 2621440 }, ...more })
  const text = (disk: object) => P.resourcesTable({ ...base, disk }).split(/<[^>]+>/).join('')
  it('a hard limit: the use is of now, and from 80% on what to do', () => {
    const calm = P.resourcesTable({ ...base, disk: hard(15 * G) })
    expect(calm).not.toMatch(/measured|⚠|class="meter (warm|hot)/)
    expect(calm).toContain('title="1,200 of 2,621,440 files"')
    const filling = P.resourcesTable({ ...base, disk: hard(16 * G) })
    expect(filling).toMatch(/class="meter warm[\s\S]*<p class="warn">⚠ Filling up: at 20 GB nothing more can be written\. .*<code>docker system prune<\/code>.*have the admin raise its limit/)
    expect(P.resourcesTable({ ...base, disk: hard(19 * G) })).toMatch(/class="meter hot[\s\S]*⚠ 19 GB[\s\S]*<p class="disk-full">⚠ Almost full: at 20 GB/)
  })
  it('over its hard limit: where it stops; almost out of files: how many', () => {
    expect(text(hard(30 * G, { over: true, hard: { held: 31 * G, files: 5, files_held: 100 } }))).toContain('Over its disk limit: at 31 GB nothing more can be written.')
    expect(text(hard(G, { hard: { held: 20 * G, files: 2600000, files_held: 2621440 } }))).toContain('Almost full: it has 2,600,000 files, and 2,621,440 are the most it can have.')
  })
  it('says which gets its hard limit, or gets it for all its files, only at its next start', () => {
    expect(text({ limit: 20 * G, used: G, measured_at: null, over: false, waits: true })).toContain('Its disk limit only warns until its next start.')
    expect(text(hard(G, { waits: true }))).toContain('Some of its files do not count yet: they do from its next start.')
    expect(P.diskLimitKind(hard(G))).toContain('counts at once')
    expect(P.diskLimitKind({ waits: true })).toContain('until its next start')
    expect(P.diskLimitKind({})).toContain('a warning only: nothing')
  })
})


describe('the backups overview', () => {
  it('lists a qemu sandbox as not backed up, with the reason and no warning', () => {
    const html = P.backupsOverview({ upkeep: null, deleted: [], problem: null },
      [{ name: 'p9m-vm', owner: 'u@x', backup: { enabled: false, last_success: null, problem: null, note: 'Backups of qemu sandboxes are not available yet' } }], {})
    expect(html).toContain('<td class="muted">Backups of qemu sandboxes are not available yet</td>')
    expect(html).not.toContain('⚠ Backups')
  })
  it("the storage's size as last measured, and when; nothing before it is", () => {
    const at = '2026-12-12T15:10:00.000Z'
    const html = P.backupsOverview({ upkeep: null, storage: { size: 3.4 * 1024 ** 3, measured_at: at }, deleted: [], problem: null }, [], {})
    expect(html).toContain(`Storage: 3.4 GB <span class="muted">(measured <time datetime="${at}">`)
    expect(P.backupsOverview({ upkeep: null, storage: null, deleted: [], problem: null }, [], {})).not.toContain('Storage:')
  })
})

describe('overview', () => {
  const G = 1024 ** 3
  const list = [
    { name: 'p9m-a', owner: 'u@x', status: 'running', disk: { used: 5 * G, limit: 20 * G, over: false } },
    { name: 'p9m-b', owner: 'u@x', status: 'exited', disk: { used: 25 * G, limit: 20 * G, over: true } },
    { name: 'p9m-c', owner: 'admin', status: 'deep_sleep', disk: { used: G, limit: 20 * G, over: false } },
  ]
  it('the line about gVisor the server sends is shown, as text; none without it', () => {
    const sum = { quota: null, archived: 0 }
    expect(P.overviewHtml({ ...sum, runtime_hint: 'run <install>' }, list, { isAdmin: true })).toContain('run &lt;install&gt;')
    expect(P.overviewHtml(sum, list, { isAdmin: true })).not.toContain('⚠ run')
    expect(P.overviewHtml(sum, list, { isAdmin: true })).not.toContain('ov-hint')
  })
  it("a user: their sandboxes of how many allowed, the states, their own list", () => {
    const html = P.overviewHtml({ quota: 3, archived: 4, server_full: false }, list.filter(s => s.owner === 'u@x'), { isAdmin: false })
    expect(html).not.toContain('slots used')
    expect(html).toMatch(/Running[\s\S]*?class="ov-num">1<small> \/ 3<\/small>/)
    expect(html).toContain('2 more can run')
    expect(html).toContain('not counted')
    expect(html).toMatch(/<a href="\/archived"[^>]*>(?:(?!<\/a>)[\s\S])*class="ov-num">4</)
    expect(html).toContain('1 over its disk limit')
    expect(html).not.toContain('Per owner')
  })
  it('a sandbox that is almost full at its hard limit gets the Disk card too, and stays in the list', () => {
    const full = { name: 'p9m-f', owner: 'u@x', status: 'running', disk: { used: 19.5 * G, limit: 20 * G, over: false, hard: { held: 20 * G, files: 1, files_held: 9 } } }
    expect(P.overviewHtml({ quota: 9, archived: 0 }, [...list, full], { isAdmin: false })).toContain('1 over its disk limit · 1 almost full')
    expect(P.mustShow(full)).toBe(true)
    expect(P.mustShow({ ...full, disk: { ...full.disk, hard: undefined } })).toBe(false)
  })
  it('the admin: why the limits only warn here, or which sandboxes still wait for their hard one', () => {
    const disk = (d: object, l: object[] = list) => P.overviewHtml({ quota: null, archived: 0, by_owner: [], resources: { cpu: { used: 0, reserved: 0, host: 4 }, memory: { used: 0, reserved: 0, host: G }, disk: { used: 0, over: 0, ...d } } }, l, { isAdmin: true }).split(/<[^>]+>/).join('')
    const waiting = [...list, { name: 'p9m-old', owner: 'u@x', status: 'exited', disk: { used: G, limit: 20 * G, over: false, waits: true } }]
    expect(disk({ hard: false, why: 'the disk has <no> project quotas' })).toContain('The disk limits only warn here: the disk has &lt;no&gt; project quotas.')
    expect(disk({ hard: true, why: null }, waiting)).toMatch(/comes with their next start: (p9m-)?old\./)
    // Turned off, not known, or none waits
    for (const [d, l] of [[{ hard: false, why: null }, list], [{}, list], [{ hard: true, why: null }, list]] as const) expect(disk(d, l)).not.toMatch(/only warn here|next start/)
  })
  it('a user: the server limit can stop them under their own quota', () => {
    expect(P.overviewHtml({ quota: 3, archived: 0, server_full: true }, [], { isAdmin: false })).toContain('the server is full')
  })
  describe('the storage', () => {
    const day = new Date(Date.now() + 23 * 864e5)
    const st = { used: 83.4 * G, sandboxes: 61 * G, images: 12.2 * G, removed_images: 3.1 * G, removed_images_until: day.toISOString(), archives: 7.1 * G, limit: 100 * G, at: new Date().toISOString() }
    const page = (storage: unknown, l: object[] = []) => P.overviewHtml({ quota: 3, archived: 4, ...(storage === undefined ? {} : { storage }) }, l, { isAdmin: false })
    const text = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/ +/g, ' ')

    it('a user: how much of theirs is used and by what, also without a sandbox', () => {
      for (const l of [[], list.slice(0, 2)]) {
        const html = page(st, l)
        expect(html).toContain('<h2>Storage</h2>')
        expect(text(html)).toContain('83.4 GB of 100 GB')
        expect(text(html)).toContain('sandboxes 61 GB · images 12.2 GB · archives 7.1 GB')
        expect(text(html)).toContain(`images of deleted sandboxes 3.1 GB, the last go on ${day.toLocaleDateString()}`)
      }
    })
    it('the bar is yellow from 80% and red from 95%', () => {
      const bar = (used: number) => /class="meter ([a-z]*)"/.exec(page({ ...st, used: used * G }))?.[1]
      expect([79, 80, 94, 95, 120].map(bar)).toEqual(['', 'warm', 'warm', 'hot', 'hot'])
    })
    it('names no day for images that do not go by themselves, and none of them when there are none', () => {
      expect(text(page({ ...st, removed_images_until: undefined }))).toContain('images of deleted sandboxes 3.1 GB, until you delete them with their archive, or the admin does')
      expect(page({ ...st, removed_images: 0, removed_images_until: undefined })).not.toContain('images of deleted')
    })
    it('without a limit only what is used; being counted; and no box when it is not known', () => {
      const free = page({ ...st, limit: null })
      expect(text(free)).toContain('83.4 GB')
      expect(free).not.toMatch(/ of 100 GB|class="meter/)
      expect(page(null)).toContain('being counted')
      expect(page(undefined)).not.toContain('<h2>Storage</h2>')
    })
    it('the Archived card says that they count', () => {
      expect(page(st)).toContain('deleted, kept · count in your storage')
      for (const s of [{ ...st, limit: null }, null, undefined]) expect(page(s)).toContain('deleted, kept, not counted')
    })
    it('the admin: per owner, those who have the most first', () => {
      const row = (owner: string, storage: unknown) => ({ owner, quota: 3, total: 0, archived: 0, storage })
      const by_owner = [row('a@x', { ...st, used: 5 * G }), row('b@x', st), row('c@x', null), row('admin', { ...st, used: 200 * G, limit: null })]
      const html = P.overviewHtml({ quota: null, archived: 0, by_owner }, [], { isAdmin: true, sorts: { 'ov-owners': { key: 'Storage', desc: true } } })
      const table = text(html.slice(html.indexOf('Per owner')))
      expect(table).toContain('83.4 GB / 100 GB')
      expect(table).toMatch(/admin API[^/]*\/[^/]*200 GB[\s\S]*b@x[\s\S]*a@x[\s\S]*c@x[\s\S]*being counted/)
      expect(table).not.toContain('200 GB /')
      expect(html).not.toContain('<h2>Storage</h2>')
      // From a server that does not tell it: no column
      expect(P.overviewHtml({ quota: null, archived: 0, by_owner: [{ owner: 'a@x', quota: 3, total: 0, archived: 0 }] }, [], { isAdmin: true })).not.toContain('Storage')
    })
  })
  it('the admin: the ready sandboxes under the host resources, and what could not be removed', () => {
    const M = 1024 ** 2
    const box = (pool: unknown, isAdmin = true) => P.overviewHtml({ quota: 3, archived: 0, by_owner: [], resources: { cpu: { used: 0, reserved: 0, host: 4 }, memory: { used: 0, reserved: 0, host: G }, disk: { used: 0, over: 0 }, pool } }, [], { isAdmin }).replace(/<[^>]+>/g, '\n')
    expect(box({ wanted: 1, ready: 1, filling: false, memory: 100 * M, stuck: [] })).toContain('Ready sandboxes: 1 of 1 · 100 MB\n')
    // Not measured yet
    expect(box({ wanted: 2, ready: 1, filling: false, memory: null, stuck: [] })).toContain('Ready sandboxes: 1 of 2\n')
    expect(box({ wanted: 1, ready: 0, filling: false, memory: null, why: 'a sandbox was made <just> now', stuck: [] })).toContain('Ready sandboxes: 0 of 1 · waiting: a sandbox was made &lt;just&gt; now\n')
    expect(box({ wanted: 1, ready: 0, filling: true, memory: null, stuck: [] })).toContain('Ready sandboxes: 0 of 1 · one is being made\n')
    const stuck = { wanted: 0, ready: 0, filling: false, memory: null, stuck: [{ name: 'p9m-k3x9q2', failures: 3, error: 'Docker says <no>' }] }
    expect(box(stuck)).toContain('p9m-k3x9q2 could not be removed (tried 3 times): Docker says &lt;no&gt;\n')
    expect(box(stuck)).not.toContain('Ready sandboxes')
    // Off, not told, or not the admin's page
    for (const [p, admin] of [[{ ...stuck, stuck: [] }, true], [undefined, true], [null, true], [stuck, false]] as const) expect(box(p, admin)).not.toMatch(/Ready sandboxes|could not be removed/)
  })
  it("the admin: users' sandboxes against the server limit, resources, disk, owners linking to the filtered list", () => {
    const sum = { archived: 9, server_limit: 30, server_used: 2, by_owner: [{ owner: 'u@x', quota: 3, total: 2, archived: 1 }, { owner: 'admin', quota: null, total: 1, archived: 8 }],
      resources: { cpu: { used: 0.5, reserved: 2, host: 20 }, memory: { used: G, reserved: 4 * G, host: 16 * G }, disk: { used: 31 * G, over: 1 } } }
    const html = P.overviewHtml(sum, list, { isAdmin: true })
    expect(html).toContain('Sandbox places used')
    expect(html).toContain('1<small> / 30</small>') // only the running one: asleep and deep sleep take no place
    expect(html).toContain('29 free')
    expect(html).not.toContain('of the admin, not counted')
    expect(html).toContain('href="/admin?status=running"')
    expect(html).toContain('Host resources')
    expect(html).toContain('0.5 of 20 cores')
    expect(html).not.toContain('class="srv"') // no whole-server number: only the sandboxes' layer
    expect(html).toContain('2 cores reserved')
    expect(html).toContain('31 GB')
    expect(html).toContain('href="/admin?owner=u%40x"')
    expect(html).toContain('1 / 3</td>') // u@x: running / quota
    expect(html).toContain('∞')
  })
  // htop showed about 4 cores busy where the sandboxes used 2.09: the rest of the server as a lighter layer
  it('the admin: the whole server next to the sandboxes, where the server could read it', () => {
    const resources = { cpu: { used: 2.09, reserved: 10, host: 8, server: 4.1 }, memory: { used: 2 * G, reserved: 24 * G, host: 32 * G, server: 4 * G }, disk: { used: 0, over: 0 } }
    const html = P.overviewHtml({ archived: 0, server_limit: 50, server_used: 3, by_owner: [], resources }, [], { isAdmin: true })
    expect(html).toContain('2.09 sandboxes · 4.1 whole server · of 8 cores')
    expect(html).toContain('class="srv" style="width:51.2%"')
    expect(html).toContain('lighter: the rest of the server')
    expect(html).toContain('10 cores reserved')
  })
  it("the admin sees the suggested server limit, and a warning when SANDBOX_MAX_TOTAL is far above it", () => {
    const G = 1024 ** 3
    const resources = { cpu: { used: 0, reserved: 0, host: 8 }, memory: { used: 0, reserved: 0, host: 32 * G }, disk: { used: 0, over: 0 },
      capacity: { ideal: 4, suggested: 8, by: 'cpu', cpu: 4, memory: 7, disk: 40 } }
    const html = P.overviewHtml({ archived: 0, server_limit: 200, server_used: 0, by_owner: [], resources }, [], { isAdmin: true })
    expect(html).toContain('Suggested server limit: <strong>8</strong>')
    expect(html).toContain('4 can use their full CPU and memory limits at once (CPU first)')
    expect(html).toContain('SANDBOX_MAX_TOTAL is 200')
    const fits = P.overviewHtml({ archived: 0, server_limit: 10, server_used: 0, by_owner: [], resources: { ...resources, capacity: { ...resources.capacity, suggested: 3, by: 'disk', disk: 3 } } }, [], { isAdmin: true })
    expect(fits).toContain('the disk holds about 3 sandboxes')
    expect(fits).toContain('SANDBOX_MAX_TOTAL is 10')
    expect(P.overviewHtml({ archived: 0, server_limit: 8, server_used: 0, by_owner: [], resources }, [], { isAdmin: true })).not.toContain('⚠ SANDBOX_MAX_TOTAL')
  })
  it('the admin without a server limit', () => {
    expect(P.overviewHtml({ archived: 0, server_limit: null, server_used: 0, by_owner: [], resources: null }, [], { isAdmin: true })).toContain('no server limit')
  })
})

describe('overview: only running sandboxes count', () => {
  it("a user at the limit: Running 1 / 1, and asleep or deep-sleeping ones are not counted", () => {
    const list = [{ name: 'p9m-a', owner: 'u@x', status: 'running' }, { name: 'p9m-b', owner: 'u@x', status: 'deep_sleep' }, { name: 'p9m-c', owner: 'u@x', status: 'exited' }]
    const html = P.overviewHtml({ quota: 1, archived: 0, server_full: false }, list, { isAdmin: false })
    expect(html).toMatch(/Running[\s\S]*?class="ov-num">1<small> \/ 1<\/small>/)
    expect(html).toContain('limit reached: Wake lets you choose one to put to sleep')
    expect(html).toMatch(/Asleep[\s\S]*?class="ov-num">1</)
    expect(html).not.toContain('slots used')
  })
  it("the admin's running sandbox takes a place too: 1 / 200", () => {
    const list = [{ name: 'p9m-r', owner: 'admin', status: 'running' }]
    const html = P.overviewHtml({ archived: 0, server_limit: 200, server_used: 1, by_owner: [], resources: null }, list, { isAdmin: true })
    expect(html).toContain('1<small> / 200</small>')
    expect(html).toContain('199 free')
    expect(html).toContain("1 of them the admin's")
  })
  // The bar under the cards read as "half the places taken" with 1 running and 1 asleep of 200
  it('the admin: the bar is the running sandboxes against the server limit, with the free places in the legend', () => {
    const list = [{ name: 'p9m-r', owner: 'admin', status: 'running' }, { name: 'p9m-s', owner: 'u@x', status: 'exited' }, { name: 'p9m-d', owner: 'u@x', status: 'deep_sleep' }]
    const html = P.overviewHtml({ archived: 0, server_limit: 200, server_used: 1, by_owner: [], resources: null }, list, { isAdmin: true })
    const stack = /<div class="ov-stack">[\s\S]*?<\/div>/.exec(html)?.[0] ?? ''
    expect(stack).toContain('class="r" style="width:0.5%"')
    expect(stack).not.toContain('class="a"') // asleep takes no place
    expect(stack).not.toContain('class="d"')
    expect(html).toContain('199 free of 200 places')
    expect(html).toContain('1 asleep')
  })
  it('the admin: asleep sandboxes take no place (letting them sleep frees it): 1 running of 19 is 1 / 200', () => {
    const list = [{ name: 'p9m-r', owner: 'admin', status: 'running' }, ...Array.from({ length: 18 }, (_, i) => ({ name: `p9m-s${i}`, owner: 'u@x', status: 'exited' }))]
    const html = P.overviewHtml({ archived: 0, server_limit: 200, server_used: 1, by_owner: [], resources: null }, list, { isAdmin: true })
    expect(html).toMatch(/Sandbox places used[\s\S]*?1<small> \/ 200<\/small>/)
    expect(html).toContain('199 free')
  })
  it("the admin: users' sandboxes in deep sleep are not counted against the server limit", () => {
    const list = [{ name: 'p9m-a', owner: 'u@x', status: 'running' }, { name: 'p9m-b', owner: 'u@x', status: 'deep_sleep' }]
    expect(P.overviewHtml({ archived: 0, server_limit: 5, server_used: 1, by_owner: [], resources: null }, list, { isAdmin: true })).toContain('1<small> / 5</small>')
  })
})

describe('overview: the running limit', () => {
  it('the admin: an owner row shows running / quota', () => {
    const list = [{ name: 'p9m-a', owner: 'u@x', status: 'running' }]
    const html = P.overviewHtml({ archived: 0, server_limit: null, server_used: 1, by_owner: [{ owner: 'u@x', quota: 3, total: 1, archived: 0 }], resources: null }, list, { isAdmin: true })
    expect(html).toContain('1 / 3</td>')
  })
  it('a user: Running 1 / 3, Asleep a plain count, no slot count', () => {
    const list = [{ name: 'p9m-c03', owner: 'u@x', status: 'running' }, { name: 'p9m-c02', owner: 'u@x', status: 'exited' }, { name: 'p9m-c01', owner: 'u@x', status: 'deep_sleep' }]
    const html = P.overviewHtml({ quota: 3, archived: 0, server_full: false }, list, { isAdmin: false })
    expect(html).toMatch(/Running[\s\S]*?class="ov-num">1<small> \/ 3<\/small>/)
    expect(html).toMatch(/Asleep[\s\S]*?class="ov-num">1</)
    expect(html).not.toContain('slots used')
  })
})

describe('placesBadge: the server places in the topbar', () => {
  it('taken / limit, the free ones in the title; orange from 90%, red when full; nothing without a limit', () => {
    const b = P.placesBadge({ used: 142, limit: 200 })
    expect(b.text).toBe('142 / 200 places')
    expect(b.title).toBe('Sandbox places on the server: 142 taken, 58 free (running and asleep sandboxes; deep sleep holds none)')
    expect(b.state).toBe('')
    expect(P.placesBadge({ used: 180, limit: 200 }).state).toBe('warn')
    expect(P.placesBadge({ used: 200, limit: 200 }).state).toBe('full')
    expect(P.placesBadge({ used: 203, limit: 200 }).title).toContain('0 free')
    expect(P.placesBadge(null)).toBeNull()
  })
})

// SANDBOX_QUOTA is guaranteed, SANDBOX_QUOTA_MAX (max_running) the most while the server has room
describe('the guarantee and the maximum', () => {
  const mine = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `p9m-${i}`, owner: 'u@x', status: 'running' }))
  it('a user under the guarantee: how many more are guaranteed, and how far they may go', () => {
    const html = P.overviewHtml({ quota: 3, max_running: 10, archived: 0, server_full: false }, mine(1), { isAdmin: false })
    expect(html).toMatch(/Running[\s\S]*?class="ov-num">1<small> \/ 3<\/small>/)
    expect(html).toContain('2 more guaranteed · up to 10 while the server has room')
  })
  it('a user above the guarantee, and at the maximum', () => {
    expect(P.overviewHtml({ quota: 3, max_running: 10, archived: 0, server_full: false }, mine(4), { isAdmin: false })).toContain('above the 3 guaranteed · up to 10 while the server has room')
    expect(P.overviewHtml({ quota: 3, max_running: 10, archived: 0, server_full: false }, mine(10), { isAdmin: false })).toContain('limit reached')
  })
  it('without a maximum above the guarantee nothing changes', () => {
    expect(P.overviewHtml({ quota: 3, max_running: 3, archived: 0, server_full: false }, mine(1), { isAdmin: false })).toContain('2 more can run')
  })
  it("the admin's owner table: running / guarantee (+ the extra)", () => {
    const html = P.overviewHtml({ archived: 0, server_limit: 200, server_used: 4, by_owner: [{ owner: 'u@x', quota: 3, max_running: 10, total: 4, archived: 0 }], resources: null }, mine(4), { isAdmin: true })
    expect(html).toContain('4 / 3 (+7)</td>')
  })
  it('quotaLine: the line on My sandboxes', () => {
    // short, beside the New sandbox button; the rest on hover
    expect(P.quotaLine({ quota: 3, max_running: 3, sandbox_count: 1 })).toEqual({ text: 'Running 1 / 3', title: '' })
    expect(P.quotaLine({ quota: 3, max_running: 10, sandbox_count: 4 })).toEqual({ text: 'Running 4 / 3 · up to 10', title: '3 running sandboxes guaranteed; up to 10 while the server has room' })
    expect(P.quotaLine({ quota: 3, max_running: null, sandbox_count: 4 })).toEqual({ text: 'Running 4 / 3 · more', title: '3 running sandboxes guaranteed; more while the server has room' })
  })
})

// Two running of two read as full, with one more allowed
describe("overview: a user's bar", () => {
  it('is scaled to their running limit, not to the sandboxes they have', () => {
    const list = [{ name: 'p9m-a', owner: 'u@x', status: 'running' }, { name: 'p9m-b', owner: 'u@x', status: 'running' }]
    const html = P.overviewHtml({ quota: 3, max_running: 4, archived: 0, server_full: false }, list, { isAdmin: false })
    expect(/<div class="ov-stack">[\s\S]*?<\/div>/.exec(html)?.[0] ?? '').toContain('class="r" style="width:50.0%"')
  })
  it('with more sandboxes than the limit, or no limit, it is the split of the list', () => {
    const list = [{ name: 'p9m-a', owner: 'u@x', status: 'running' }, { name: 'p9m-b', owner: 'u@x', status: 'exited' }, { name: 'p9m-c', owner: 'u@x', status: 'exited' }]
    expect(P.overviewHtml({ quota: 2, max_running: 2, archived: 0, server_full: false }, list, { isAdmin: false })).toContain('class="r" style="width:33.3%"')
    expect(P.overviewHtml({ quota: null, max_running: null, archived: 0, server_full: false }, list, { isAdmin: false })).toContain('class="r" style="width:33.3%"')
  })
})

describe('the Containers tab', () => {
  const containers = [
    { name: 'claude-dev', project: 'claude', service: 'claude', image: 'claude-devcontainer:latest', state: 'running', status: 'Up 2 hours' },
    { name: 'old<b>', project: null, service: null, image: 'alpine', state: 'exited', status: 'Exited (0) 3 days ago' },
  ]
  it('a running sandbox loads its containers, a sleeping one offers to wake it; Simple has no such tab', () => {
    expect(P.renderPanel(running, { ...ctx, tab: 'containers' })).toContain('data-containers')
    const asleep = P.renderPanel({ ...running, status: 'exited' }, { ...ctx, tab: 'containers' })
    expect(asleep).toContain('wake it to see its containers')
    expect(asleep).toContain('data-act="start"')
    expect(P.renderPanel(running, { ...ctx, simple: true })).not.toContain('data-tab="containers"')
  })
  it('a terminal for each running container only, names escaped', () => {
    const html = P.containersTable({ containers })
    expect(html).toContain('data-container-terminal="claude-dev"')
    expect(html).toContain('claude / claude')
    expect(html).toContain('Up 2 hours')
    expect(html).toContain('old&lt;b&gt;')
    expect(html.match(/data-container-terminal/g)).toHaveLength(1)
    expect(P.containersTable({ containers: [] })).toContain('No containers')
    expect(html).not.toContain('not shown')
    expect(P.containersTable({ containers, more: true })).toContain('There are more, not shown here')
  })
})

describe('the Files tab', () => {
  const listing = { path: '/root/app', roots: ['/root', '/home', '/srv', '/opt'], max_upload: 100 * 1024 ** 2, entries: [
    { name: 'src', type: 'dir', size: 4096, mtime: '2026-10-04T14:00:00.000Z' },
    { name: 'notes <b>.md', type: 'file', size: 2048, mtime: '2026-10-04T14:58:00.000Z' },
    { name: 'latest', type: 'link', size: 7, mtime: '2026-10-04T14:00:00.000Z' },
  ] }
  it('is a tab; a running sandbox loads its files, a sleeping one offers to wake it', () => {
    expect(P.TABS.map(([id]: string[]) => id)).toEqual(['apps', 'containers', 'access', 'egress', 'keys', 'files', 'resources', 'registry', 'settings'])
    expect(P.renderPanel(running, { ...ctx, tab: 'files' })).toContain('data-files')
    const asleep = P.renderPanel({ ...running, status: 'exited' }, { ...ctx, tab: 'files' })
    expect(asleep).toContain('wake it to see its files')
    expect(asleep).toContain('data-act="start"')
  })
  it('the four folders, the path to click back along, folders to open, files to download', () => {
    const html = P.filesView(listing, { ...ctx, name: 'p9m-shop' })
    expect(html).toContain('data-files-path="/srv"')
    expect(html).toContain('data-files-path="/root"') // the crumb back to /root
    expect(html).toContain('data-files-path="/root/app/src"')
    expect(html).toContain('href="/sandboxes/p9m-shop/files/content?path=%2Froot%2Fapp%2Fnotes%20%3Cb%3E.md"')
    expect(html).toContain('notes &lt;b&gt;.md')
    expect(html).not.toContain('notes <b>')
    expect(html).toContain('2 KB')
    expect(html).toContain('data-files-delete="/root/app/notes &lt;b&gt;.md"')
    expect(html).toContain('data-files-input')
    expect(html).toContain('up to 100 MB a file')
    expect(html).toContain('href="/sandboxes/p9m-shop/files/content?path=%2Froot%2Fapp"') // the folder as a tar
  })
  it('an empty folder says where files can go', () => {
    expect(P.filesView({ ...listing, entries: [] }, { ...ctx, name: 'p9m-shop' })).toContain('Empty: drop files or folders here')
    expect(P.filesView(listing, { ...ctx, name: 'p9m-shop' })).toContain('Upload folder…<input type="file" webkitdirectory data-files-input hidden>')
  })
  const vol = { name: 'shop_db', path: '/var/lib/docker/volumes/shop_db/_data', project: 'shop', containers: [{ name: 'shop-db-1', service: 'db', running: true, mount: '/var/lib/postgresql/data' }] }
  it('a Volumes chip next to the four folders', () => {
    const html = P.filesView(listing, { ...ctx, name: 'p9m-shop' })
    expect(html).toContain('data-files-volumes')
    expect(html).not.toMatch(/files-root on[^>]*data-files-volumes/)
  })
  it('in a volume: the crumbs start at the volume, a running app using it is a warning', () => {
    const html = P.filesView({ ...listing, path: `${vol.path}/base` }, { ...ctx, name: 'p9m-shop', volume: vol })
    expect(html).toMatch(/files-root on[^>]*data-files-volumes/)
    expect(html).toContain(`data-files-path="${vol.path}">shop_db</button> / <button class="link" data-files-path="${vol.path}/base">base</button>`)
    expect(html).toContain('db (shop-db-1) is running')
    expect(html).not.toContain('Only /root, /home, /srv and /opt are shown')
    const stopped = P.filesView({ ...listing, path: vol.path }, { ...ctx, name: 'p9m-shop', volume: { ...vol, containers: [{ ...vol.containers[0], running: false }] } })
    expect(stopped).not.toContain('is running')
  })
  it('a container named as its service is named once', () => {
    const solo = { ...vol, containers: [{ name: 'portainer', service: 'portainer', running: true, mount: '/data' }] }
    expect(P.filesView({ ...listing, path: vol.path }, { ...ctx, name: 'p9m-shop', volume: solo })).toContain('>portainer is running')
  })
  it("volumesView: the sandbox's volumes to open, who uses them; none says so", () => {
    const html = P.volumesView({ volumes: [vol, { name: '3f9a <x>', path: '/var/lib/docker/volumes/3f9a/_data', project: null, containers: [] }] }, { ...ctx, name: 'p9m-shop' })
    expect(html).toContain(`data-files-path="${vol.path}"`)
    expect(html).toContain('/var/lib/postgresql/data')
    expect(html).toContain('3f9a &lt;x&gt;')
    expect(html).toMatch(/files-root on[^>]*data-files-volumes/)
    expect(P.volumesView({ volumes: [] }, { ...ctx, name: 'p9m-shop' })).toContain('No volumes')
    expect(html).not.toContain('not shown')
    expect(P.volumesView({ volumes: [vol], more: true }, { ...ctx, name: 'p9m-shop' })).toContain('There are more, not shown here')
  })
})

describe('Apps: the Hub', () => {
  it('marks the apps on the Hub, with a link to it, and names published ones that have no web address', () => {
    const s = { ...running, hub: { enabled: true, url: 'https://hub.lvh.me', published: ['shop-portainer.lvh.me'], unlinked: ['worker'] } }
    const apps = panelOf(P.renderPanel(s, ctx), 'apps')
    expect(apps).toContain('<a class="tag" href="https://hub.lvh.me" target="_blank" rel="noopener">On the Hub</a>')
    expect(apps.match(/On the Hub/g)).toHaveLength(1)
    // Warnings are on the Details tab, not among the apps
    expect(apps).not.toContain('has no web address')
    expect(panelOf(P.renderPanel(s, ctx), 'settings')).toContain('worker: published, but has no web address (publish a port on all interfaces)')
  })
  it('shows nothing about the Hub without it', () => {
    expect(panelOf(P.renderPanel(running, ctx), 'apps')).not.toContain('On the Hub')
  })
})

describe('Apps: an unusable p9m.image', () => {
  it('says why the image is ignored', () => {
    const s = { ...running, hub: { enabled: true, url: 'https://hub.lvh.me', published: [], unlinked: [], bad_image: ['web'] } }
    const details = panelOf(P.renderPanel(s, ctx), 'settings')
    expect(details).toContain('<h3>Warnings</h3>')
    expect(details).toContain('web: p9m.image is ignored: use a path inside the app, e.g. /shot.png')
    expect(panelOf(P.renderPanel(running, ctx), 'settings')).not.toContain('Warnings')
  })
})

describe('Details: what the last cleaning freed', () => {
  it('shows the prune line without its tag and the time ago; no row without it', () => {
    const s = { ...running, last_prune: { at: '2026-10-04T13:00:00Z', line: '[p9m-prune] freed 9.8GB (images 8.1GB, build cache 1.7GB)' } }
    const d = panelOf(P.renderPanel(s, ctx), 'settings')
    expect(d).toContain('Last cleaned when it stopped:')
    expect(d).toContain('freed 9.8GB (images 8.1GB, build cache 1.7GB)')
    expect(d).not.toContain('[p9m-prune]')
    expect(d).toContain('(2 h ago)')
    expect(panelOf(P.renderPanel({ ...running, last_prune: null }, ctx), 'settings')).not.toContain('Last cleaned')
  })
  it('and the total of them, since when; nothing freed is said, too', () => {
    const at = '2026-10-04T13:00:00Z'
    const of = (prune_total: unknown) => panelOf(P.renderPanel({ ...running, last_prune: { at, line: '[p9m-prune] off' }, prune_total }, ctx), 'settings')
    expect(of({ bytes: 12_340_000_000, since: at })).toMatch(/Freed by cleaning in total:[\s\S]*12\.3 GB[\s\S]*since/)
    expect(of({ bytes: 457_000, since: at })).toContain('457 kB')
    expect(of({ bytes: 0, since: at })).toContain('nothing yet')
    for (const none of [null, undefined]) expect(of(none)).not.toContain('in total')
  })
  it('no row for a record without it', () => {
    expect(panelOf(P.renderPanel(running, ctx), 'settings')).not.toContain('Last cleaned')
  })
})

describe('Details: when it last ran', () => {
  const asleep = { ...running, status: 'exited', stops_at: null, deep_sleep_at: '2026-10-11T15:00:00Z', last_running_at: '2026-09-13T15:00:00Z', last_running_estimated: false }
  it('asleep: "Last ran 3 weeks ago" on the Details tab, the exact time on hover; not in the header', () => {
    const html = P.renderPanel(asleep, ctx)
    expect(panelOf(html, 'settings')).toMatch(/Last ran<\/td><td><span title="[^"]*2026[^"]*">3 weeks ago<\/span>/)
    expect(html.slice(0, html.indexOf('role="tablist"'))).not.toContain('Last ran')
  })
  it('deep sleep with an estimate: "~"', () => {
    const html = P.renderPanel({ ...asleep, status: 'deep_sleep', deep_sleep_at: null, last_running_at: '2026-08-04T15:00:00Z', last_running_estimated: true }, ctx)
    expect(panelOf(html, 'settings')).toContain('>~2 months ago</span>')
  })
  it('always on the Details tab: "now (running)" while it runs, "unknown" when it is not known', () => {
    expect(panelOf(P.renderPanel(running, ctx), 'settings')).toMatch(/Last ran<\/td><td>now \(running\)<\/td>/)
    expect(panelOf(P.renderPanel({ ...asleep, last_running_at: null }, ctx), 'settings')).toMatch(/Last ran<\/td><td><span class="muted">unknown<\/span><\/td>/)
  })
  it('the tab is called Details', () => {
    expect(P.TABS.find(([id]: string[]) => id === 'settings')[1]).toBe('Details')
  })
})

describe('header: going to sleep', () => {
  it('running with its session just expired: "Going to sleep…", not "not started yet"', () => {
    const html = P.renderPanel({ ...running, stops_at: null, going_to_sleep: true }, ctx)
    expect(html).toContain('Going to sleep…')
    expect(html).not.toContain('The idle countdown has not started yet')
  })
})

describe('beside the open tab: what is always in view', () => {
  const side = (s: object, c: object = ctx) => /<aside class="details-side"[\s\S]*<\/aside>/.exec(P.renderPanel(s, c))![0]
  const shown = (html: string) => [...html.matchAll(/data-side="(\w+)">(?:<div class="warnings">)?<h[23]>(\w+)/g)].map(m => m[2])
  const warned = { ...running, hub: { published: [], unlinked: ['worker'] }, backup: { enabled: true, last_success: '2026-10-04T03:00:00Z', problem: null } }

  it('use, sleep times, warnings and the last backup', () => {
    const html = side(warned)
    expect(shown(html)).toEqual(['Resources', 'Sleep', 'Warnings', 'Backups'])
    expect(html).toContain('sleeps after 30m')
    expect(html).toContain('deep sleep after 7d')
    expect(html).toContain('12 h ago')
    expect(shown(side(running))).toEqual(['Resources', 'Sleep'])
    expect(side({ ...running, idle_timeout: 'off', deep_sleep_after: 'off' })).toMatch(/never sleeps[\s\S]*no deep sleep/)
  })
  it('not what the open tab shows itself', () => {
    expect(shown(side(warned, { ...ctx, tab: 'resources' }))).toEqual(['Sleep', 'Warnings', 'Backups'])
    expect(shown(side(warned, { ...ctx, tab: 'settings' }))).toEqual(['Resources'])
  })
  it('Simple: no resources; nothing left beside Details: no column', () => {
    expect(shown(side(warned, { ...ctx, simple: true }))).toEqual(['Sleep', 'Warnings', 'Backups'])
    expect(side(warned, { ...ctx, simple: true, tab: 'settings' })).toContain('aria-label="At a glance" hidden>')
  })
  it('no button there: changing is on the tabs', () => {
    expect(side(warned)).not.toContain('<button')
  })
})

describe('gonePanel: a name with nothing to show', () => {
  it('a heading for the focus, the reason read out, both escaped', () => {
    const html = P.gonePanel('p9m-<b>', 'x & y', ctx)
    expect(html).toContain('<h1 id="details-title" tabindex="-1">&lt;b&gt;</h1>')
    expect(html).toContain('<p class="muted" role="status">x &amp; y</p>')
  })
})

describe('Simple view', () => {
  const simple = { ...ctx, simple: true }
  const asleep = { ...running, status: 'exited' }

  it('only the Apps, Outgoing and Details tabs', () => {
    const html = P.renderPanel(running, simple)
    expect([...html.matchAll(/data-tab="(\w+)"/g)].map(m => m[1])).toEqual(['apps', 'egress', 'keys', 'settings'])
    expect(html).not.toContain('data-tabpanel="access"')
  })
  it('a tab only Advanced has falls back to Apps', () => {
    expect(P.renderPanel(running, { ...simple, tab: 'files' })).toContain('aria-selected="true" aria-controls="tabpanel-apps"')
  })
  it('the header: Sleep or Wake only, no Terminal or Logs', () => {
    const head = P.renderPanel(running, simple).split('<div class="tabs"')[0]
    expect(head).toContain('data-act="stop"')
    expect(head).not.toContain('data-act="terminal"')
    expect(head).not.toContain('data-act="logs"')
    const sleeping = P.renderPanel(asleep, simple).split('<div class="tabs"')[0]
    expect(sleeping).toContain('data-act="start"')
    expect(sleeping).not.toContain('data-act="logs"')
  })
  it('Apps: App and Web only, the Hub tag kept, and the agent button for the owner', () => {
    const apps = panelOf(P.renderPanel({ ...running, hub: { published: ['shop-inner-web-port80.lvh.me'], unlinked: [] } }, simple), 'apps')
    expect(apps).toContain('<th>App</th><th>Web</th></tr>')
    expect(apps).not.toContain('data-connect')
    expect(apps).not.toContain('-tcp.lvh.me')
    expect(apps).toContain('On the Hub')
    expect(apps).toContain('data-act="export">Let your agent deploy…</button>')
    expect(panelOf(P.renderPanel(running, { ...simple, me: 'someone-else' }), 'apps')).not.toContain('data-act="export"')
  })
  it('the agent button also with no apps yet', () => {
    expect(panelOf(P.renderPanel({ ...running, apps: [], tunnel_urls: [], tcp_addresses: [] }, simple), 'apps')).toContain('data-act="export"')
  })
  it('Details: no Owner, Runtime · Template or Compose; sleep, last ran and the danger zone stay', () => {
    const d = panelOf(P.renderPanel(running, simple), 'settings')
    expect(d).not.toContain('Owner')
    expect(d).not.toContain('Runtime · Template')
    expect(d).not.toContain('data-act="compose"')
    expect(d).toContain('Last ran')
    expect(d).toContain('data-act="sleep"')
    expect(d).toContain('Danger zone')
  })
  it('Advanced (no ctx.simple) keeps every tab and the TCP columns', () => {
    const html = P.renderPanel(running, ctx)
    expect([...html.matchAll(/data-tab="(\w+)"/g)].map(m => m[1])).toEqual(['apps', 'containers', 'access', 'egress', 'keys', 'files', 'resources', 'registry', 'settings'])
    expect(panelOf(html, 'apps')).toContain('data-connect')
  })
})

describe('initCommand', () => {
  it('the /p9m:init line with the address and the sandbox', () => {
    expect(P.initCommand('https://p9m.example.com', 'shop')).toBe('/p9m:init https://p9m.example.com shop')
  })
  it('drops a trailing slash of the address', () => {
    expect(P.initCommand('https://p9m.example.com/', 'shop')).toBe('/p9m:init https://p9m.example.com shop')
  })
  it('refuses what could break out of the line', () => {
    expect(() => P.initCommand('https://p9m.example.com; rm -rf ~', 'shop')).toThrow()
    expect(() => P.initCommand('https://p9m.example.com', 'shop $(id)')).toThrow()
    expect(() => P.initCommand('https://p9m.example.com', 'Shop')).toThrow()
    expect(() => P.initCommand('https://p9m.example.com', '')).toThrow()
  })
})

describe('Apps: access', () => {
  const withAccess = { ...running, apps: [
    { url: 'shop-inner-web-port8080.lvh.me', port: 8080, service: 'web', answers: true, access: 'owner' },
    { url: 'shop-inner-web-port80.lvh.me', port: 80, service: 'web2', answers: true, access: 'domain' },
    { url: 'shop-portainer.lvh.me', port: 9000, service: 'portainer', answers: true, access: 'public' },
  ] }
  it('a tag for owner-only and domain apps, none for public', () => {
    const apps = panelOf(P.renderPanel(withAccess, { ...ctx, simple: true }), 'apps')
    expect(apps).toContain('<span class="tag" title="p9m.access: owner">Owner only</span>')
    expect(apps).toContain('<span class="tag" title="p9m.access: domain">Your domain</span>')
    expect((apps.match(/class="tag"/g) ?? []).length).toBe(2)
  })
  it('Details warns about an invalid p9m.access and an owner-only app that is published', () => {
    const d = panelOf(P.renderPanel({ ...withAccess, apps: [{ ...withAccess.apps[0], access_invalid: true }], hub: { published: [], unlinked: [], owner_only: ['adm'] } }, ctx), 'settings')
    expect(d).toContain('web: p9m.access is not public, certificate, domain, invited or owner; only the owner can open it')
    expect(d).toContain("adm: published, but not open to the Hub's visitors: set p9m.access: domain")
  })
})

describe('Apps: invited', () => {
  const inv = (extra: Record<string, unknown>) => ({ ...running, apps: [{ url: 'shop-inner-web-port8080.lvh.me', port: 8080, service: 'web', answers: true, access: 'invited', ...extra }] })
  it('an invited app: Invited: N, the list in its title', () => {
    const apps = panelOf(P.renderPanel(inv({ allow: ['anna@customer.com', '@partner.org'] }), ctx), 'apps')
    expect(apps).toContain('<span class="tag" title="p9m.allow: anna@customer.com, @partner.org">Invited: 2</span>')
    expect((apps.match(/class="tag"/g) ?? []).length).toBe(1)
  })
  it('no list: Invited: 0, owner and admin only', () => {
    expect(panelOf(P.renderPanel(inv({}), ctx), 'apps')).toContain('<span class="tag" title="p9m.allow: (nobody; owner and admin only)">Invited: 0</span>')
  })
  it('the Hub off: Owner only, saying why, never Invited', () => {
    const apps = panelOf(P.renderPanel(inv({ allow: ['anna@customer.com'], invited_needs_hub: true }), ctx), 'apps')
    expect(apps).toContain('<span class="tag" title="p9m.access: invited, but the Hub is off (HUB_ENABLED): only the owner and the admin get in">Owner only</span>')
    expect(apps).not.toContain('Invited:')
  })
  it('Details warns about an invalid or ignored p9m.allow, and invited without the Hub', () => {
    expect(panelOf(P.renderPanel(inv({ allow_invalid: true }), ctx), 'settings')).toContain('web: p9m.allow is not valid; only the owner and the admin get in')
    expect(panelOf(P.renderPanel(inv({ access: 'domain', allow_ignored: true }), ctx), 'settings')).toContain('web: p9m.allow is ignored: p9m.access is not invited')
    expect(panelOf(P.renderPanel(inv({ invited_needs_hub: true }), ctx), 'settings')).toContain('web: p9m.access: invited needs the Hub (HUB_ENABLED); only the owner and the admin get in')
  })
})

describe('App names (granted by the admin)', () => {
  const withAlso = { ...running, app_names: ['aaa'], apps: [{ url: 'shop-inner-web-port8080.lvh.me', port: 8080, service: 'web', answers: true, also: ['aaa.example.com'] }] }
  it('an app that answers at a granted name: an extra link to it', () => {
    const apps = panelOf(P.renderPanel(withAlso, ctx), 'apps')
    expect(apps).toContain('href="https://aaa.example.com"')
    expect(apps).toContain('also at aaa.example.com ↗')
  })
  it('the admin edits them on Details; the owner sees them read-only, nothing when none', () => {
    const admin = P.appNamesSection(withAlso, { ...ctx, isAdmin: true })
    expect(admin).toContain('data-app-names-form')
    expect(admin).toContain('value="aaa"')
    const owner = P.appNamesSection(withAlso, { ...ctx, isAdmin: false })
    expect(owner).not.toContain('data-app-names-form')
    expect(owner).toContain('aaa')
    expect(P.appNamesSection({ ...running, app_names: [] }, { ...ctx, isAdmin: false })).toBe('')
    expect(panelOf(P.renderPanel(withAlso, { ...ctx, isAdmin: true }), 'settings')).toContain('data-app-names-form')
  })
  it('a grant that clashes now: a warning', () => {
    const d = panelOf(P.renderPanel({ ...withAlso, app_names_inactive: [{ name: 'aaa', reason: 'it overlaps the addresses of sandbox aaa' }] }, ctx), 'settings')
    expect(d).toContain('aaa: not active: it overlaps the addresses of sandbox aaa')
  })
})

describe('loadingPanel', () => {
  it("right after a click: the new sandbox's name and status at once, its details loading (no tabs yet)", () => {
    const html = P.loadingPanel({ name: 'p9m-shop', status: 'exited' }, ctx)
    expect(html).toContain('<h1 id="details-title" tabindex="-1">shop</h1>')
    expect(html).toContain('asleep')
    expect(html).toContain('Loading')
    expect(html).not.toContain('role="tab"')
  })
  it('escapes the name', () => {
    expect(P.loadingPanel({ name: 'p9m-<x>', status: 'running' }, ctx)).not.toContain('<x>')
  })
})

describe('matchesFilter (the sandbox list filter)', () => {
  const shop = { name: 'p9m-shop', owner: 'anna@example.com', status: 'exited', template: 'starter', runtime: 'sysbox', apps: [{ service: 'web', url: 'shop-web.lvh.me' }] }
  it('matches everything without text', () => {
    expect(P.matchesFilter(shop, '')).toBe(true)
    expect(P.matchesFilter(shop, '   ')).toBe(true)
  })
  it('finds a word in the name, owner, status (as shown), template, runtime or an app; case does not matter', () => {
    for (const q of ['SHOP', 'anna', 'asleep', 'exited', 'starter', 'sysbox', 'web', 'shop-web.lvh']) expect(P.matchesFilter(shop, q), q).toBe(true)
    expect(P.matchesFilter(shop, 'blog')).toBe(false)
  })
  it('every word must match', () => {
    expect(P.matchesFilter(shop, 'shop asleep')).toBe(true)
    expect(P.matchesFilter(shop, 'shop running')).toBe(false)
  })
  it('a failed start is found as failed', () => {
    expect(P.matchesFilter({ ...shop, start_error: 'boom' }, 'failed')).toBe(true)
  })
})

describe('usersTable (Overview, admin)', () => {
  const now = Date.parse('2026-10-20T12:00:00Z')
  const users = [
    { sub: 'anna@example.com', first_seen: '2026-10-01T10:00:00Z', last_seen: '2026-10-20T11:00:00Z', last_sign_in: '2026-10-18T12:00:00Z', sign_ins: 4, sandboxes_created: 2, last_sandbox_created: '2026-10-02T10:00:00Z', sandboxes_now: 1, last_api_use: '2026-10-19T12:00:00Z' },
    { sub: 'bob@example.com', first_seen: '2026-10-10T10:00:00Z', last_seen: '2026-10-10T10:00:00Z', last_sign_in: '2026-10-10T10:00:00Z', sign_ins: 1, sandboxes_created: 0, last_sandbox_created: null, sandboxes_now: 0, last_api_use: null },
    { sub: 'carl@example.com', first_seen: null, last_seen: null, last_sign_in: null, sign_ins: 0, sandboxes_created: 0, last_sandbox_created: null, sandboxes_now: 1, last_api_use: null },
    { sub: '<b>x</b>@example.com', first_seen: '2026-10-10T10:00:00Z', last_seen: '2026-10-10T10:00:00Z', last_sign_in: null, sign_ins: 0, sandboxes_created: 0, last_sandbox_created: null, sandboxes_now: 0, last_api_use: null },
  ]
  const html = P.usersTable(users, now)
  const row = (sub: string) => html.split(`<tr data-user="${sub}">`)[1]?.split('</tr>')[0] ?? ''

  it('one row per account: last seen, sign-ins, sandboxes now / created, last API use', () => {
    const a = row('anna@example.com')
    expect(a).toContain('1 h ago')
    expect(a).toContain('>4<')
    expect(a).toContain('1 / 2')
    expect(a).toContain('1 d ago')
  })
  it('marks who signed in but never created a sandbox', () => {
    expect(row('bob@example.com')).toContain('no sandbox yet')
    expect(row('anna@example.com')).not.toContain('no sandbox yet')
  })
  it('an owner from before the stats: no dates, not marked', () => {
    const c = row('carl@example.com')
    expect(c).toContain('—')
    expect(c).not.toContain('no sandbox yet')
  })
  it('escapes the account name and has a delete button per row', () => {
    expect(html).not.toContain('<b>x</b>')
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;@example.com')
    expect(html).toMatch(/<button[^>]*data-user-delete="anna@example\.com"/)
  })
  it('Sign everyone out: a dangerous action under the title', () => {
    expect(html).toMatch(/<h2>Users<\/h2><p><button type="button" class="danger" data-sign-out-all>Sign everyone out<\/button>/)
  })
  it('nothing to show: no table', () => {
    expect(P.usersTable([], now)).toBe('')
  })
})

describe('nowInDeepSleep: what is said after an unmount that left no containers', () => {
  it('says so, and why it cannot start yet when that is known', () => {
    expect(P.nowInDeepSleep({ deep_sleep: true })).toBe('The sandbox is in deep sleep now: its containers are gone, its data is there.')
    expect(P.nowInDeepSleep({ deep_sleep: true, not_moved: 'A disk is in the way.' })).toBe('The sandbox is in deep sleep now: its containers are gone, its data is there. A disk is in the way.')
    for (const none of [undefined, null, {}, { mounts: [] }]) expect(P.nowInDeepSleep(none)).toBe('')
  })
})

describe('removedNamesBox (Overview, admin): the names of removed sandboxes', () => {
  it('whose each was, whether there are images, and a button to free it; an unknown owner is said', () => {
    const html = P.removedNamesBox([{ name: 'shop', owner: '<b>a</b>@x.test', removed_at: '2026-10-20T11:00:00Z', images: true }, { name: 'base', owner: null, images: false }], Date.parse('2026-10-20T12:00:00Z'))
    const [shop, base] = html.split(/<tbody[^>]*>/)[1].split('</tr>')
    expect(shop).toContain('&lt;b&gt;a&lt;/b&gt;@x.test')
    expect(shop).toContain('1 h ago')
    expect(shop).toContain('<td>yes</td>')
    expect(shop).toMatch(/<button[^>]*data-name-free="shop"/)
    expect(base).toContain('not known')
    expect(base).toContain('<td>no</td>')
  })
  it('how many an owner has, once it is more than one', () => {
    const of = (name: string, owner: string | null) => ({ name, owner, images: false })
    const rows = P.removedNamesBox([of('a', 'x@x.test'), of('b', 'x@x.test'), of('c', 'y@x.test'), of('d', null), of('e', null)]).split(/<tbody[^>]*>/)[1].split('</tr>')
    expect(rows.slice(0, 5).map((r: string) => /\d+ names/.exec(r)?.[0] ?? '')).toEqual(['2 names', '2 names', '', '', ''])
  })
  it('the day the images go by themselves, when they do', () => {
    const at = '2099-01-28T12:00:00Z', of = (more: object) => P.removedNamesBox([{ name: 'shop', owner: 'x@x.test', images: true, ...more }])
    expect(of({ images_until: at })).toContain(`<td>yes until ${new Date(at).toLocaleDateString()}</td>`)
    expect(of({ images_until: at })).toContain('by themselves')
    expect(of({})).not.toContain('by themselves')
    // Over: something is in the way, or it is about to
    expect(of({ images_until: '2026-01-28T12:00:00Z' })).toContain('<td>yes</td>')
  })
  it('none: no box', () => { expect(P.removedNamesBox([])).toBe('') })
})

describe('alsoUnmounted: what is said after an unmount that took others with it', () => {
  it('names them; nothing when there are none', () => {
    const m = (host: string, target: string) => ({ host, target, readonly: true })
    expect(P.alsoUnmounted([m('/srv', '/mnt/all'), m('/srv/p9m/data', '/mnt/d')])).toBe("Unmounted too, since they are no longer allowed (Purgatorium's or Docker's own files are in them): /srv on /mnt/all, /srv/p9m/data on /mnt/d.")
    expect(P.alsoUnmounted([m('/srv', '/mnt/all')])).toBe("Unmounted too, since it is no longer allowed (Purgatorium's or Docker's own files are in it): /srv on /mnt/all.")
    for (const none of [undefined, []]) expect(P.alsoUnmounted(none)).toBe('')
  })
})

describe('mountsSection (Resources tab): host folders mounted into the sandbox', () => {
  const m = { host: '/srv/shared/<team>', target: '/mnt/team', readonly: true }
  const user = { ...ctx, isAdmin: false, me: 'alice@example.com' }
  it('the admin, HOST_MOUNT_ROOTS set: the list with a remove button each, and the add form', () => {
    const html = P.mountsSection({ ...running, mounts: [m], host_mount_roots: ['/srv/shared'] }, ctx)
    expect(html).toContain('/srv/shared/&lt;team&gt;')
    expect(html).not.toContain('<team>')
    expect(html).toContain('/mnt/team')
    expect(html).toContain('read-only')
    expect(html).toMatch(/<button[^>]*data-mount-remove="\/mnt\/team"/)
    expect(html).toContain('data-mount-form')
    expect(html).toMatch(/<input[^>]*name="host"/)
    expect(html).toMatch(/<input[^>]*name="target"[^>]*placeholder="\/mnt\//)
    expect(html).toMatch(/<input type="checkbox" name="readonly"/)
    expect(html).toContain('/srv/shared')
    // In the Resources tab
    expect(panelOf(P.renderPanel({ ...running, mounts: [m], host_mount_roots: ['/srv/shared'] }, { ...ctx, tab: 'resources' }), 'resources')).toContain('data-mount-form')
  })
  it('the admin, the feature off: no form; mounts already there can still be removed', () => {
    expect(P.mountsSection({ ...running, mounts: [], host_mount_roots: [] }, ctx)).toBe('')
    const html = P.mountsSection({ ...running, mounts: [m], host_mount_roots: [] }, ctx)
    expect(html).toContain('data-mount-remove')
    expect(html).not.toContain('data-mount-form')
  })
  it('the owner: the list, read-only, only when there is one', () => {
    const html = P.mountsSection({ ...running, owner: 'alice@example.com', mounts: [m] }, user)
    expect(html).toContain('/mnt/team')
    expect(html).not.toContain('data-mount-remove')
    expect(html).not.toContain('data-mount-form')
    expect(P.mountsSection({ ...running, owner: 'alice@example.com', mounts: [] }, user)).toBe('')
    expect(P.mountsSection({ ...running, owner: 'alice@example.com' }, user)).toBe('')
  })
  it('Simple (no Resources tab): the list, read-only, on the Details tab', () => {
    const s = { ...running, owner: 'alice@example.com', mounts: [m], host_mount_roots: ['/srv/shared'] }
    for (const c of [{ ...user, simple: true }, { ...ctx, simple: true }]) {
      const html = panelOf(P.renderPanel(s, { ...c, tab: 'settings' }), 'settings')
      expect(html).toContain('/mnt/team')
      expect(html).not.toContain('data-mount-remove')
      expect(html).not.toContain('data-mount-form')
    }
    expect(panelOf(P.renderPanel(s, { ...user, tab: 'settings' }), 'settings')).not.toContain('/mnt/team')
  })
})

describe('a sandbox being created', () => {
  it('is labelled creating…, and counted as running', () => {
    expect(P.statusLabel('creating')).toBe('creating…')
    expect(P.countsOf([{ status: 'creating' }, { status: 'exited' }], 3, 0)).toMatchObject({ running: 1, asleep: 1, deep_sleep: 0, free: 2 })
  })
})

describe("Apps: the links", () => {
  // The apps' sign-in is on USER_HOST, where who sees the console may have no session (theirs is UI_HOST's): they open an
  // app through /auth/app/start on the page's own host, which hands the app a ticket from the session there
  const start = (url: string) => `href="/auth/app/start?rd=${encodeURIComponent(url).replace(/&/g, '&amp;')}"`
  it('the admin: open ↗ goes through /auth/app/start on this host', () => {
    const apps = panelOf(P.renderPanel(running, ctx), 'apps')
    expect(apps).toContain(start('https://shop-inner-web-port80.lvh.me/'))
    expect(apps).not.toContain('href="https://shop-inner-web-port80.lvh.me"')
  })
  it("the admin: Portainer's address too", () => {
    const access = panelOf(P.renderPanel(running, ctx), 'access')
    expect(access).toContain(start('https://shop-portainer.lvh.me/'))
  })
  it('a user in the console: the same', () => {
    expect(panelOf(P.renderPanel(running, { ...ctx, isAdmin: false, simple: true }), 'apps')).toContain(start('https://shop-inner-web-port80.lvh.me/'))
  })
})

describe('how long the create took', () => {
  it('Details: Created in, from the server', () => {
    expect(panelOf(P.renderPanel({ ...running, created_in_ms: 42400 }, ctx), 'settings')).toContain('<td class="k">Created in</td><td>42 s</td>')
    expect(panelOf(P.renderPanel({ ...running, created_in_ms: 65000 }, ctx), 'settings')).toContain('<td>1 min 5 s</td>')
    // Made before it was kept: no row
    expect(panelOf(P.renderPanel(running, ctx), 'settings')).not.toContain('Created in')
  })
  it('a stopwatch while it is being created, ticking from when it started', () => {
    const started = Date.parse('2026-10-04T14:59:48Z')
    expect(P.stopwatch(started, ctx.now)).toBe(`<span data-since="${started}">0:12</span>`)
    expect(P.stopwatch(started - 60000, ctx.now)).toContain('>1:12<')
    expect(P.creatingPanel('p9m-shop', started, ctx)).toContain('Creating… <span data-since=')
    expect(P.elapsed(started, ctx.now)).toBe('0:12')
  })
})

describe('while it wakes', () => {
  const since = Date.parse('2026-10-04T14:59:53Z') // 7 s before ctx.now
  const asleep = { status: 'exited', wake_s: { sleep: 12, deep_sleep: 48 } }
  it('the row: a stopwatch from the click, and how long its wakes from that state usually take', () => {
    expect(P.wakingHtml(asleep, since, { now: ctx.now })).toBe(`waking… <span data-since="${since}">0:07</span> (usually ~12 s)`)
    expect(P.wakingHtml({ ...asleep, status: 'created' }, since, { now: ctx.now })).toContain('(usually ~12 s)')
    expect(P.wakingHtml({ ...asleep, status: 'deep_sleep' }, since, { now: ctx.now })).toContain('(usually ~48 s)')
    expect(P.wakingHtml({ status: 'deep_sleep', wake_s: { deep_sleep: 65 } }, since, { now: ctx.now })).toContain('(usually ~1 min 5 s)')
  })
  it('not measured yet from that state: the stopwatch alone', () => {
    expect(P.wakingHtml({ status: 'exited' }, since, { now: ctx.now })).toBe(`waking… <span data-since="${since}">0:07</span>`)
    expect(P.wakingHtml({ status: 'deep_sleep', wake_s: { sleep: 12 } }, since, { now: ctx.now })).toBe(`waking… <span data-since="${since}">0:07</span>`)
  })
  it('the panel: the deep-sleep hint when there is no average', () => {
    expect(P.wakingHtml({ status: 'deep_sleep' }, since, { now: ctx.now, panel: true })).toBe(`waking… <span data-since="${since}">0:07</span> (from deep sleep this takes up to a minute)`)
    expect(P.wakingHtml(asleep, since, { now: ctx.now, panel: true })).toBe(`waking… <span data-since="${since}">0:07</span> (usually ~12 s)`)
  })
  it('a value that is not a number is not shown', () => {
    expect(P.wakingHtml({ status: 'exited', wake_s: { sleep: '<b>9</b>' } }, since, { now: ctx.now })).not.toContain('<b>')
    expect(P.wakingHtml({ status: 'exited', wake_s: { sleep: '<b>9</b>' } }, since, { now: ctx.now })).not.toContain('usually')
  })
})

describe('vanished: the sandbox whose details are shown is gone from the list (archived elsewhere)', () => {
  const list = [{ name: 'p9m-a' }]
  it('gone: not in the list, not being created', () => {
    expect(P.vanished('p9m-x', list, new Map())).toBe(true)
  })
  it('still there, being created, or nothing shown: not gone', () => {
    expect(P.vanished('p9m-a', list, new Map())).toBe(false)
    expect(P.vanished('p9m-x', list, new Map([['p9m-x', 1]]))).toBe(false)
    expect(P.vanished(null, list, new Map())).toBe(false)
  })
})

describe('Details: backups (GET /sandboxes/:name/backups)', () => {
  const at = '2026-12-08T03:04:00.000Z'
  const view = {
    enabled: true, last_success: at, problem: null, doing: null, being_made: [], warnings: [], notes: [],
    schedule: { cron: '0 3 * * *', time_zone: 'Europe/Budapest', text: 'Every day at 03:00' },
    last: { at, result: 'ok', text: `${at}, stopped for 1 min 10 s` },
    backups: [{ id: 'a'.repeat(64), at, stopped_ms: 70000, note: null }, { id: 'b'.repeat(64), at: '2026-12-07T03:03:00.000Z', stopped_ms: 60000, note: null }],
    last_restore: null,
    can: { enable: true, disable: true, back_up_now: true, restore_in_place: true, restore_as_new: true },
  }
  const bctx = { ...ctx, name: 'p9m-shop', zone: 'Europe/Budapest' }

  it('only while backups are on on the server: the section loads its own data', () => {
    expect(panelOf(P.renderPanel({ ...running, backup: { enabled: false, last_success: null, problem: null } }, ctx), 'settings')).toContain('data-backups')
    expect(panelOf(P.renderPanel(running, ctx), 'settings')).not.toContain('data-backups')
  })

  it('the state, the schedule and its zone, the last one, the list; times not as ISO', () => {
    const html = P.backupsSection(view, bctx)
    expect(html).toContain('<span class="bk-state on">On</span>')
    expect(html).toContain('Every day at 03:00 <span class="muted">Europe/Budapest</span>')
    expect(html).toContain('stopped for 1 min 10 s')
    expect(html.replace(/<[^>]*>/g, '')).not.toContain(at)
    expect(html).toContain(`datetime="${at}"`)
    expect(html.match(/data-backup-restore=/g)).toHaveLength(4) // as new and in place, for each
  })

  it("each backup's size and what it added; about what they take in the storage, by the schedule", () => {
    const G = 1024 ** 3, M = 1024 ** 2
    const html = P.backupsSection({ ...view, stored: 1.2 * G, backups: [{ ...view.backups[0], size: 4.8 * G, added: 35 * M }, { ...view.backups[1], size: null, added: null }] }, bctx)
    expect(html).toContain('<span class="muted bk-size">4.8 GB, 35 MB new</span>')
    expect(html.match(/bk-size/g)).toHaveLength(1) // one made by an older restic shows none
    expect(html).toMatch(/Europe\/Budapest<\/span><\/span><span class="muted">about 1\.2 GB in storage<\/span>/)
    expect(P.backupsSection(view, bctx)).not.toContain('in storage')
  })

  it('the same buttons as the owner\'s page, as far as the admin may: another\'s cannot be turned on or changed', () => {
    const mine = P.backupsSection(view, bctx)
    for (const s of ['data-backup-on', 'data-backup-off', 'data-backup-now', 'Change…']) expect(mine).toContain(s)
    const theirs = P.backupsSection({ ...view, can: { ...view.can, enable: false } }, bctx)
    expect(theirs).not.toContain('data-backup-on')
    expect(theirs).toContain('data-backup-off')
    const off = P.backupsSection({ ...view, enabled: false, schedule: null, last: null, backups: [], can: { ...view.can, enable: false, disable: false, back_up_now: false } }, bctx)
    expect(off).toContain('<span class="bk-state">Off</span>')
    expect(off).toContain('Only its owner can turn them on.')
    expect(off).not.toMatch(/data-backup-(on|off|now)/)
    const reader = P.backupsSection({ ...view, can: { enable: false, disable: false, back_up_now: false, restore_in_place: false, restore_as_new: false } }, bctx)
    expect(reader).not.toMatch(/data-backup-(on|off|now|restore)/)
  })

  it('turning on says what it means, in the page\'s words; the zone is the browser\'s', async () => {
    const page = await import('../../services/backup/words')
    // and sizes, as the page says them
    for (const b of [0, 400 * 1024, 35 * 1024 ** 2, 1024 ** 3, 4.83 * 1024 ** 3, 2000 * 1024 ** 3]) expect(P.fmtBytes(b)).toBe(page.bytesText(b))
    const off = P.backupsSection({ ...view, enabled: false, schedule: null, backups: [], last: null }, bctx)
    expect(off).toContain(page.TURN_ON_TEXT)
    expect(off).toContain('Turn on…')
    expect(off).toContain('Time zone: Europe/Budapest')
    expect(P.backupsSection(view, bctx)).not.toContain(page.TURN_ON_TEXT)
    const restoring = P.backupsSection(view, bctx)
    for (const words of [page.AS_NEW_TEXT, page.KEPT_TEXT]) expect(restoring).toContain(words)
    // The server names the new one: the form asks for nothing
    const asNew = /<form data-backup-restore="[^"]*" data-how="new">.*?<\/form>/s.exec(restoring)![0]
    expect(asNew).not.toMatch(/<input|Its name/)
    expect(restoring).toContain('What it holds now is backed up first, and that is kept for seven days.')
  }, 60_000) // the module brings the backup services with it

  it('in place asks for its name typed, as the page does', () => {
    const html = P.backupsSection(view, bctx)
    expect(html).toMatch(/Type <code>shop<\/code> to confirm<input name="confirm" required/)
    expect(html).toContain('<button class="danger">Restore in place</button>')
  })

  it('what is being done, warnings, notes, a restore: escaped', () => {
    const html = P.backupsSection({
      ...view, doing: 'Being backed up', being_made: ['Being restored as <x>'], warnings: ['Its last restore did not finish: <img src=x onerror=alert(1)>'], notes: ['Not backed up: the server\'s folders mounted into it'],
      last: { at, result: 'failed', message: '<script>', text: `⚠ Failed, ${at}: <script>` },
      last_restore: { at, result: 'ok', as: 'p9m-copy', text: `Restored as copy, ${at} ⚠ its apps did not answer` },
      backups: [{ ...view.backups[0], note: 'what it held before a restore, kept until 2026-12-15T03:04:00.000Z' }],
    }, bctx)
    expect(html).toContain('<span class="status starting">Being backed up</span>')
    expect(html).toContain('<span class="status starting">Being restored as &lt;x&gt;</span>')
    expect(html).toContain('<p class="bk-warn">⚠ Its last restore did not finish: &lt;img src=x onerror=alert(1)&gt;</p>')
    expect(html).toContain('<p class="bk-warn">⚠ Failed, ')
    expect(html).toContain(': &lt;script&gt;</p>')
    expect(html).not.toMatch(/<script|<img/)
    expect(html).toContain('what it held before a restore, kept until <time')
    expect(html).toMatch(/Restored as copy, <time[^>]*>[^<]+<\/time><p class="bk-warn">⚠ its apps did not answer<\/p>/)
  })

  it('a damaged backup.json: said, and not taken for backups that are off', async () => {
    const { DAMAGED } = await import('../../services/backup/words')
    const html = P.backupsSection({ ...view, enabled: false, schedule: null, last: null, last_success: null, backups: [], problem: DAMAGED,
      can: { enable: false, disable: false, back_up_now: false, restore_in_place: false, restore_as_new: false } }, bctx)
    expect(html).toContain(`<p class="bk-warn">⚠ ${DAMAGED}</p>`)
    expect(html).not.toContain('Only its owner')
  }, 60_000)

  it('a failed backup\'s problem is said once, on its Last line', () => {
    const html = P.backupsSection({ ...view, problem: `Failed, ${at}: x`, last: { at, result: 'failed', message: 'x', text: `⚠ Failed, ${at}: x` } }, bctx)
    expect(html.match(/Failed, /g)).toHaveLength(1)
  })

  it('the form\'s schedule as a cron', () => {
    expect(P.backupCron({ when: 'daily', time: '04:30', day: '1', cron: '' })).toEqual({ cron: '30 4 * * *' })
    expect(P.backupCron({ when: 'weekly', time: '03:00', day: '0', cron: '' })).toEqual({ cron: '0 3 * * 0' })
    expect(P.backupCron({ when: 'cron', time: '', day: '', cron: ' 0 */6 * * * ' })).toEqual({ cron: '0 */6 * * *' })
    expect(P.backupCron({ when: 'daily', time: '25:00', day: '', cron: '' })).toEqual({ error: 'Give a time, like 03:00' })
  })
})

describe('the sandbox list: ⚠ for a backup problem', () => {
  it('a failed or missed backup, or a restore that did not finish', () => {
    expect(P.backupMark({ backup: { enabled: true, last_success: null, problem: 'Failed, 2026-12-08T03:04:00.000Z: <x>' } })).toMatch(/^ <span class="warn" title="Backup: Failed, [^"]*: &lt;x&gt;">⚠<\/span>/)
    expect(P.backupMark({ backup: { enabled: true, last_success: null, problem: null } })).toBe('')
    expect(P.backupMark({})).toBe('')
  })
})

describe('overview: backups (admin)', () => {
  const list = [
    { name: 'p9m-shop', owner: 'u@x', status: 'running', backup: { enabled: true, last_success: '2026-12-08T03:04:00.000Z', problem: 'Missed, 2026-12-09T03:00:00.000Z: the upload ahead was not done' } },
    { name: 'p9m-blog', owner: 'admin', status: 'exited', backup: { enabled: false, last_success: null, problem: null } },
  ]
  const sum = { archived: 0, server_limit: null, server_used: 0, by_owner: [], resources: null }
  const backups = { upkeep: { at: '2026-12-07T02:00:00.000Z', result: 'failed', message: 'pack <3f1> is damaged' }, deleted: [{ name: 'p9m-gone', owner: 'b@x', deleted_at: '2026-12-05T10:00:00.000Z', kept_until: '2027-01-04T10:00:00.000Z', backups: 2, last_backup_at: '2026-12-04T03:04:00.000Z' }], problem: null }
  const section = (html: string) => /<section class="ov-box ov-backups"[^>]*>[\s\S]*?<\/section>/.exec(html)?.[0] ?? ''

  it('every sandbox with its state and last success, those without backups too', () => {
    const html = section(P.overviewHtml({ ...sum, backups }, list, { isAdmin: true, shortName: (n: string) => n.replace(/^p9m-/, '') }))
    expect(html).toMatch(/<td>shop<\/td><td>u@x<\/td><td>On<\/td><td><time[^>]*>[^<]+<\/time><\/td><td class="warn">⚠ Missed, /)
    expect(html).toMatch(/<td>blog<\/td><td>admin API<\/td><td class="muted">Off<\/td><td class="muted">—<\/td><td><\/td>/)
  })

  it('deleted sandboxes whose backups are kept', () => {
    const html = section(P.overviewHtml({ ...sum, backups }, list, { isAdmin: true }))
    expect(html).toContain('Deleted, backups kept')
    expect(html).toMatch(/<td>p9m-gone<\/td><td>b@x<\/td>/)
  })

  it('a failed upkeep stands out', () => {
    const failed = section(P.overviewHtml({ ...sum, backups }, list, { isAdmin: true }))
    expect(failed).toMatch(/<p class="bk-warn">⚠ The upkeep failed, <time[^>]*>[^<]+<\/time>: pack &lt;3f1&gt; is damaged<\/p>/)
    const ok = section(P.overviewHtml({ ...sum, backups: { ...backups, upkeep: { at: '2026-12-07T02:00:00.000Z', result: 'ok' } } }, list, { isAdmin: true }))
    expect(ok).toMatch(/<p class="muted">The last upkeep went well, <time/)
    expect(section(P.overviewHtml({ ...sum, backups: { ...backups, upkeep: null } }, list, { isAdmin: true }))).toContain('No upkeep yet')
  })

  it('the admin\'s own deleted sandboxes: restored on the Backups page, which the admin reaches too', () => {
    const mine = { ...backups.deleted[0], name: 'p9m-old', owner: 'admin' }
    const html = section(P.overviewHtml({ ...sum, backups: { ...backups, deleted: [backups.deleted[0], mine] } }, list, { isAdmin: true }))
    expect(html).toMatch(/<td>p9m-old<\/td><td>admin API<\/td>[\s\S]*?<a href="\/backups">Restore…<\/a><\/td><\/tr>/)
    expect(html.match(/<a href="\/backups">Restore…<\/a>/g)).toHaveLength(1) // another's is its owner's to restore
    expect(html).not.toContain('Details tab')
  })

  it('the card: a failed upkeep alone shows no 0', () => {
    const only = P.overviewHtml({ ...sum, backups }, list.map(s => ({ ...s, backup: { ...s.backup, problem: null } })), { isAdmin: true })
    expect(only).toMatch(/<span>Backups<\/span>[\s\S]*?<div class="ov-num">failed<\/div><div class="ov-sub">the upkeep failed<\/div>/)
    expect(P.overviewHtml({ ...sum, backups }, list, { isAdmin: true })).toMatch(/<div class="ov-num">1<\/div><div class="ov-sub">1 with a problem · the upkeep failed<\/div>/)
  })

  it('nothing of it while backups are off on the server', () => {
    expect(P.overviewHtml(sum, list, { isAdmin: true })).not.toContain('ov-backups')
  })
})

describe('tokenAccess: the Access column of the tokens list', () => {
  const names = new Set(['p9m-a', 'p9m-b'])
  const short = (n: string) => n.replace(/^p9m-/, '')

  it('a creator token says how many sandboxes it has, with their names on hover', () => {
    const html = P.tokenAccess({ kind: 'creator', sandbox: null, sandboxes: ['p9m-a', 'p9m-b'] }, names, short)
    expect(html).toContain('Claude desktop: 2 sandboxes')
    expect(html).toContain('title="a, b"')
    expect(html).not.toContain('all sandboxes')
  })

  it('a creator token with one sandbox, and with none yet, reads in the singular or plural', () => {
    expect(P.tokenAccess({ kind: 'creator', sandbox: null, sandboxes: ['p9m-a'] }, names, short)).toContain('Claude desktop: 1 sandbox<')
    expect(P.tokenAccess({ kind: 'creator', sandbox: null, sandboxes: [] }, names, short)).toContain('Claude desktop: 0 sandboxes')
  })

  it('an ordinary token keeps its sandbox, or all sandboxes; a deleted one is marked', () => {
    expect(P.tokenAccess({ kind: null, sandbox: null, sandboxes: null }, names, short)).toBe('all sandboxes')
    expect(P.tokenAccess({ kind: null, sandbox: 'p9m-a', sandboxes: null }, names, short)).toBe('a')
    expect(P.tokenAccess({ kind: null, sandbox: 'p9m-gone', sandboxes: null }, names, short)).toContain('(deleted)')
  })

  it('escapes sandbox names', () => {
    const html = P.tokenAccess({ kind: 'creator', sandbox: null, sandboxes: ['p9m-<i>x</i>'] }, null, short)
    expect(html).not.toContain('<i>')
    expect(html).toContain('&lt;i&gt;x&lt;/i&gt;')
  })
})

describe('deepSleepCell (the list)', () => {
  const now = Date.parse('2026-12-12T12:00:00Z')
  const at = '2026-12-18T12:00:00Z'
  it('counts down for a sandbox asleep as exited', () => {
    expect(P.deepSleepCell({ status: 'exited', deep_sleep_after: '7d', deep_sleep_at: at }, now)).toContain('6 d')
  })
  // An image migration makes an asleep sandbox anew without starting it: Docker says "created"
  it('counts down for a sandbox asleep as created, as the details panel does', () => {
    expect(P.deepSleepCell({ status: 'created', deep_sleep_after: '7d', deep_sleep_at: at }, now)).toContain('6 d')
  })
  it('says never when deep sleep is off, and when it comes for a running one', () => {
    expect(P.deepSleepCell({ status: 'created', deep_sleep_after: 'off' }, now)).toContain('never')
    expect(P.deepSleepCell({ status: 'running', deep_sleep_after: '7d' }, now)).toContain('7d after sleep')
  })
})

describe('diskCell (the list)', () => {
  const now = Date.parse('2026-12-12T12:00:00Z')
  const GB = 1024 ** 3
  it('shows the last measurement, with the limit and its age on hover', () => {
    const cell = P.diskCell({ status: 'exited', disk: { used: 1.5 * GB, limit: 20 * GB, measured_at: '2026-12-12T11:45:00Z', over: false } }, now)
    expect(cell).toContain('1.5 GB')
    expect(cell).toMatch(/title="[^"]*20 GB[^"]*15 min/)
    expect(cell).not.toContain('⚠')
  })
  it('warns over the limit', () => {
    expect(P.diskCell({ status: 'running', disk: { used: 25 * GB, limit: 20 * GB, measured_at: '2026-12-12T11:59:00Z', over: true } }, now)).toContain('⚠')
  })
  // The total is everything it keeps on the host: the hover says what it is made of
  it('the breakdown on hover: the inner Docker, each volume by where the sandbox sees it, its containers last', () => {
    const MB = 1024 ** 2
    const disk = { used: 1.2 * GB, limit: 20 * GB, measured_at: '2026-12-12T11:45:00Z', over: false,
      parts: { containers: 10 * MB, sandbox_root: 900 * MB, docker_data: 143 * MB, sandbox_home: 150 * MB, odd: 2 * MB },
      paths: { docker_data: '/var/lib/docker', sandbox_root: '/root', sandbox_home: '/home' } }
    const cell = P.diskCell({ status: 'running', disk }, now)
    expect(cell).toContain('>1.2 GB<')
    expect(cell).toContain('1.2 GB: inner Docker 143 MB, /root 900 MB, /home 150 MB, odd 2 MB, containers 10 MB')
    expect(P.diskBreakdown({ ...disk, parts: null })).toBe('')
  })
  it('a hard limit: yellow from 80%, red and marked from 95%, with what to do on hover; its age is not said', () => {
    const cell = (used: number) => P.diskCell({ status: 'running', disk: { used: used * GB, limit: 20 * GB, measured_at: '2026-12-12T11:45:00Z', over: false, hard: { held: 20 * GB, files: 5, files_held: 100 } } }, now)
    expect(cell(15)).toBe('<span title="15 GB of 20 GB">15 GB</span>')
    expect(cell(16)).toMatch(/^<span class="warn" title="16 GB of 20 GB\nFilling up: [^"]*have the admin raise its limit\.">16 GB</)
    expect(cell(19)).toMatch(/^<span class="disk-full" title="[^"]*Almost full[^"]*">⚠ 19 GB</)
  })
  // Measured in the background (du of its volumes): a new sandbox has no figure for a minute or so
  it('says it is not measured yet, and a dash while it is being created', () => {
    expect(P.diskCell({ status: 'running', disk: { used: null, limit: 20 * GB, measured_at: null, over: false } }, now)).toContain('measuring')
    expect(P.diskCell({ status: 'creating' }, now)).toContain('—')
  })
})

// A VM sandbox (no Docker): no Containers tab, no Volumes chip, and its apps are the ports declared in the Ports editor
describe('VM sandboxes in the console', () => {
  const vm = { ...running, runtime: 'sysbox-vm', docker: false, apps: [] }
  it('has no Containers tab; a Docker sandbox keeps it', () => {
    expect(P.tabsOf({ docker: false }).map(([id]: string[]) => id)).not.toContain('containers')
    expect(P.tabsOf({}).map(([id]: string[]) => id)).toContain('containers')
    expect(P.renderPanel(vm, { ...ctx, docker: false })).not.toContain('data-tab="containers"')
  })
  it('its Files have no Volumes chip', () => {
    expect(P.rootChips(['/root', '/etc'], '/root', { docker: false })).not.toContain('data-files-volumes')
    expect(P.rootChips(['/root'], '/root', {})).toContain('data-files-volumes')
    const d = { path: '/etc', roots: ['/root', '/home', '/srv', '/opt', '/etc'], entries: [], max_upload: 1024 }
    const html = P.filesView(d, { name: 'p9m-vm', now: ctx.now, docker: false })
    expect(html).not.toContain('data-files-volumes')
    expect(html).not.toContain('under Volumes')
  })
  it('the apps tab holds the Ports editor when its apps are declared', () => {
    const html = P.renderPanel(vm, { ...ctx, docker: false, apps: 'declared' })
    expect(html).toContain('data-ports')
    expect(html).not.toContain('publish a port on all interfaces')
  })
  it('a port shows its number, name and access', () => {
    const html = P.portsEditor([{ port: 8080, name: 'web', type: 'http', access: 'public' }], {})
    expect(html).toMatch(/<input[^>]*name="port"[^>]*value="8080"/)
    expect(html).toMatch(/<input[^>]*name="name"[^>]*value="web"/)
    expect(html).toMatch(/<option value="public" selected>/)
    expect(html).toMatch(/<option value="http" selected>/)
    expect(html).toMatch(/data-ports-tcp-warning hidden/)
  })
  it('a tcp port shows that its address needs no sign-in', () => {
    const html = P.portsEditor([{ port: 5432, name: 'db', type: 'tcp' }], {})
    expect(html).toContain('A TCP address is reachable without signing in.')
    expect(html).not.toMatch(/data-ports-tcp-warning hidden/)
  })
  it("keeps an invited port's allow list", () => {
    const html = P.portsEditor([{ port: 3000, name: 'app', type: 'http', access: 'invited', allow: ['a@b.c', '@d.e'] }], {})
    expect(html).toContain('value="a@b.c, @d.e"')
  })
  it('an empty list shows one blank row and Save', () => {
    const html = P.portsEditor([], {})
    expect(html.match(/data-ports-row/g)).toHaveLength(1)
    expect(html).toMatch(/<input[^>]*name="port"[^>]*value=""/)
    expect(html).toContain('data-ports-add')
    expect(html).toMatch(/<button[^>]*data-ports-save/)
  })
  it('escapes what it shows', () => {
    expect(P.portsEditor([{ port: 1, name: '"><x', type: 'http' }], {})).not.toContain('"><x')
  })
})

describe('portsUnchanged: whether leaving would lose something of the Ports editor', () => {
  const loaded = [{ port: 8080, name: 'web', type: 'http' }, { port: 81, name: 'adm', type: 'http', access: 'invited', allow: ['a@x.test', '@y.test'] }]
  const rows = [{ port: '8080', name: 'web', type: 'http', access: '', allow: '' }, { port: '81', name: 'adm', type: 'http', access: 'invited', allow: 'a@x.test, @y.test' }]
  it('as loaded, also with an empty row added or a change undone', () => {
    expect(P.portsUnchanged(rows, loaded)).toBe(true)
    expect(P.portsUnchanged([...rows, { port: '', name: '', type: 'http', access: '', allow: '' }], loaded)).toBe(true)
    expect(P.portsUnchanged([{ port: '', name: '', type: 'http', access: '', allow: '' }], [])).toBe(true)
  })
  it('a row added, changed or removed', () => {
    expect(P.portsUnchanged([...rows, { port: '', name: 'x', type: 'http', access: '', allow: '' }], loaded)).toBe(false)
    expect(P.portsUnchanged([{ ...rows[0], type: 'tcp' }, rows[1]], loaded)).toBe(false)
    expect(P.portsUnchanged([rows[0], { ...rows[1], allow: 'a@x.test' }], loaded)).toBe(false)
    expect(P.portsUnchanged([rows[0]], loaded)).toBe(false)
  })
})

describe('portsFromForm (what Save sends)', () => {
  it('reads the rows, drops blank ones, and sends allow only for invited', () => {
    const rows = [
      { port: '8080', name: 'web', type: 'http', access: 'public', allow: 'x@y.z' },
      { port: '', name: '', type: 'http', access: '', allow: '' },
      { port: '5432', name: 'db', type: 'tcp', access: '', allow: '' },
      { port: '3000', name: 'app', type: 'http', access: 'invited', allow: 'a@b.c, @d.e' },
    ]
    expect(P.portsFromForm(rows)).toEqual([
      { port: 8080, name: 'web', type: 'http', access: 'public' },
      { port: 5432, name: 'db', type: 'tcp' },
      { port: 3000, name: 'app', type: 'http', access: 'invited', allow: ['a@b.c', '@d.e'] },
    ])
  })
})

describe('a long-lived Claude login stored in the sandbox', () => {
  const login = { stored: true, checked_at: '2026-10-04T14:59:00.000Z' }
  const TEXT = 'A long-lived Claude login is stored in this sandbox.'
  const ACT = 'data-act="remove-claude-login"'

  it('says so, with a button to remove it, on every tab and in the simple view', () => {
    for (const c of [ctx, { ...ctx, tab: 'settings' }, { ...ctx, simple: true }]) {
      const html = P.renderPanel({ ...running, claude_login: login }, c)
      expect(html).toContain(TEXT)
      expect(html).toContain('claude.ai account settings')
      expect(html).toContain(ACT)
      expect(html).not.toContain('Start the sandbox to remove it.')
    }
  })

  it('not running: the last known state, and no button', () => {
    const html = P.renderPanel({ ...running, status: 'exited', claude_login: login }, ctx)
    expect(html).toContain(TEXT)
    expect(html).toContain('Start the sandbox to remove it.')
    expect(html).not.toContain(ACT)
  })

  it('nothing without one, or before the first check', () => {
    for (const claude_login of [{ ...login, stored: false }, null, undefined]) {
      const html = P.renderPanel({ ...running, claude_login }, ctx)
      expect(html).not.toContain(TEXT)
      expect(html).not.toContain(ACT)
    }
  })
})

describe('a locked sandbox', () => {
  const lock = { role: 'user', by: 'ann@x.test', at: '2026-10-04T14:00:00Z' }
  const asleep = { ...running, status: 'exited', stops_at: null, usage: null }
  const head = (s: object, c: object = ctx) => /<div class="panel-head">[\s\S]*?(?=<div class="tabs")/.exec(P.renderPanel(s, c))![0]
  const acts = (s: object, c?: object) => [...head(s, c).matchAll(/data-act="([^"]+)"/g)].map(m => m[1]).filter(a => a !== 'keep-awake')

  it('the buttons, by state', () => {
    expect(acts(running)).toEqual(['terminal', 'logs', 'stop', 'lock'])
    expect(acts(asleep)).toEqual(['start', 'logs', 'lock'])
    expect(acts({ ...asleep, status: 'deep_sleep' })).toEqual(['start', 'lock'])
    expect(acts({ ...running, locked: lock })).toEqual(['terminal', 'logs', 'stop', 'unlock'])
    expect(acts({ ...asleep, locked: lock })).toEqual(['unlock'])
    expect(acts({ ...asleep, status: 'deep_sleep', locked: lock })).toEqual(['unlock'])
    expect(acts({ ...asleep, status: 'starting' })).toEqual([])
  })
  it('Simple: Sleep or Wake, and Lock or Unlock', () => {
    const simple = { ...ctx, simple: true }
    expect(acts(running, simple)).toEqual(['stop', 'lock'])
    expect(acts(asleep, simple)).toEqual(['start', 'lock'])
    expect(acts({ ...asleep, locked: lock }, simple)).toEqual(['unlock'])
  })
  it("an admin's lock has no Unlock for who is none", () => {
    const admins = { role: 'admin', at: lock.at }
    expect(acts({ ...asleep, locked: admins }, { ...ctx, isAdmin: false })).toEqual([])
    expect(head({ ...asleep, locked: admins }, { ...ctx, isAdmin: false })).toContain('Locked by an admin')
    expect(acts({ ...asleep, locked: { ...admins, by: 'boss@x.test' } })).toEqual(['unlock'])
  })
  it('says who locked it and what that means, in words', () => {
    expect(head({ ...running, locked: lock })).toMatch(/Locked by ann@x\.test on .*once it sleeps, nothing wakes it/)
    const html = head({ ...asleep, locked: lock })
    expect(html).toMatch(/Locked by ann@x\.test on .*nothing wakes it until it is unlocked/)
    expect(html).not.toContain('opening an app wakes it')
    expect(P.renderPanel({ ...asleep, locked: lock }, ctx)).not.toContain('opening one wakes the sandbox')
    expect(head({ ...asleep, locked: { ...lock, by: '<b>x' } })).not.toContain('<b>x')
  })
  it('a lock with no name or time (its file is damaged)', () => {
    expect(head({ ...asleep, locked: { role: 'admin', at: '' } })).toMatch(/Locked by an admin: /)
  })
  it('the mark beside the status: a padlock and the word', () => {
    expect(P.lockMark({ locked: lock })).toContain('locked')
    expect(P.lockMark({})).toBe('')
    expect(head({ ...asleep, locked: lock })).toContain(P.lockMark({ locked: lock }))
  })
  it('no Wake in any tab once it sleeps', () => {
    const html = P.renderPanel({ ...asleep, status: 'deep_sleep', locked: lock }, ctx)
    expect(html).not.toContain('data-act="start"')
    expect(panelOf(html, 'files')).toContain('locked: unlock it')
  })
  it('the list finds it by "locked"', () => {
    expect(P.matchesFilter({ ...asleep, locked: lock }, 'locked')).toBe(true)
    expect(P.matchesFilter(asleep, 'locked')).toBe(false)
  })
})

describe('panelKey: what the panel is drawn from', () => {
  const base = { name: 'p9m-a', status: 'running', stops_at: '2026-12-19T18:11:33.000Z', stops_in: 1200, usage: { cpu: 1 } }
  it('does not change when a kept-alive session moves the sleep time, or the use changes', () => {
    expect(P.panelKey({ ...base, stops_at: '2026-12-19T18:11:53.000Z', stops_in: 1220, usage: { cpu: 9 } })).toBe(P.panelKey(base))
  })
  // The kernel's count is of now: the page was drawn anew, with everything open in it closed, at each poll
  it("does not change with the disk's use, but with its limit", () => {
    const disk = { limit: 20e9, used: 5e9, measured_at: '2026-12-19T18:11:33.000Z', over: false, hard: { held: 20e9, files: 100, files_held: 2e6 } }
    const key = P.panelKey({ ...base, disk })
    expect(P.panelKey({ ...base, disk: { ...disk, used: 6e9, measured_at: '2026-12-19T18:11:35.000Z', hard: { ...disk.hard, files: 101 } } })).toBe(key)
    expect(P.panelKey({ ...base, disk: { ...disk, limit: 30e9 } })).not.toBe(key)
    // The dialog of the limits is filled from it, with what the limit does to this sandbox
    expect(JSON.parse(key).disk.limit).toBe(20e9)
    const kinds = [disk, { ...disk, hard: undefined, waits: true }, { ...disk, hard: undefined }].map(d => [P.diskLimitKind(JSON.parse(P.panelKey({ ...base, disk: d })).disk), P.diskLimitKind(d)])
    for (const [inDialog, real] of kinds) expect(inDialog).toBe(real)
    expect(new Set(kinds.map(([k]) => k)).size).toBe(3)
  })
  it('changes when the countdown starts or stops, and when anything else changes', () => {
    expect(P.panelKey({ ...base, stops_at: null, stops_in: undefined })).not.toBe(P.panelKey(base))
    expect(P.panelKey({ ...base, status: 'exited' })).not.toBe(P.panelKey(base))
  })
})

describe('other public ports', () => {
  const at = (h: string) => h.replace(/:443$/, '') + ':8443'
  const ports = { ...running, tunnel_urls: running.tunnel_urls.map(at), apps: running.apps.map(a => ({ ...a, url: at(a.url) })), tcp_addresses: running.tcp_addresses.map(t => ({ ...t, address: at(t.address) })),
    ssh: { ...running.ssh, address: at(running.ssh.address) }, extras: { ...running.extras, portainer_url: 'https://shop-portainer.lvh.me:8443' },
    docker_access: { host: 'shop-docker.lvh.me', port: 8443, state: 'ready' },
    hub: { enabled: true, url: 'https://hub.lvh.me:8443', published: ['shop-portainer.lvh.me:8443'], unlinked: [] } }
  it('the links, the copied addresses and the Hub mark go by the addresses with their port', () => {
    const html = P.renderPanel(ports, ctx)
    const apps = panelOf(html, 'apps'), access = panelOf(html, 'access')
    expect(apps).toContain('/auth/app/start?rd=https%3A%2F%2Fshop-inner-web-port80.lvh.me%3A8443%2F')
    expect(apps).toContain('data-connect="shop-inner-db-port5432-tcp.lvh.me:8443"')
    expect(apps.match(/On the Hub/g)).toHaveLength(1)
    expect(P.appRows(ports).filter((r: { url: string | null; tcp: unknown }) => r.url && r.tcp)).toHaveLength(2)
    expect(access).toContain('/auth/app/start?rd=https%3A%2F%2Fshop-portainer.lvh.me%3A8443%2F')
    expect(access).toContain('data-copy-text="shop-docker.lvh.me:8443"')
    expect(html).not.toContain(':443')
  })
})

describe('Portainer made before the server had a certificate', () => {
  it('is shown: its address is compared by name, http and https having ports of their own', () => {
    const html = P.renderPanel({ ...running, tunnel_urls: ['shop-portainer.lvh.me:8443'], extras: { portainer_url: 'http://shop-portainer.lvh.me:8080', portainer_password: 'x' } }, ctx)
    expect(panelOf(html, 'access')).toContain('rd=http%3A%2F%2Fshop-portainer.lvh.me%3A8080%2F')
  })
})

describe('the archived sandboxes', () => {
  const a = (o: object) => ({ name: 'p9m-shop', owner: 'ann', archived_at: '2026-12-01T10:20:30.400Z', size: 1024 ** 3, images: false, backups: 0, ...o })
  it('what else is kept, and the sizes together', () => {
    expect([a({}), a({ images: true }), a({ backups: 1 }), a({ images: true, backups: 3 })].map(P.archiveKept)).toEqual(['', 'images', '1 backup', 'images, 3 backups'])
    expect(P.archiveKept(a({ images: true, images_until: '2099-01-28T12:00:00Z', backups: 1 }))).toBe(`images until ${new Date('2099-01-28T12:00:00Z').toLocaleDateString()}, 1 backup`)
    expect(P.archiveTotal([a({}), a({ size: null }), a({ size: 1024 ** 3 / 2 })])).toBe('3 archived · 1.5 GB')
    expect(P.archiveTotal([])).toBe('')
  })
  it('how long until the server deletes it by itself', () => {
    const now = Date.parse('2026-12-28T12:00:00Z')
    expect(['2027-01-09T12:00:00Z', '2026-12-29T13:00:00Z', '2026-12-29T11:00:00Z', '2026-12-28T11:00:00Z'].map(at => P.goesIn(at, now))).toEqual(['in 12 days', 'in 2 days', 'within a day', 'soon'])
  })
  it('several together, for the question before they are deleted', () => {
    expect(P.archivesPicked([a({}), a({ size: null, images: true }), a({ backups: 2, parts: true }), a({ backups: 1 })]))
      .toEqual({ count: 4, size: '3 GB', unknown: true, images: true, backups: 3, parts: true })
    expect(P.archivesPicked([a({})])).toMatchObject({ images: false, backups: 0, parts: false, unknown: false })
  })
  it('its columns: the owner for the admin only; the largest first', () => {
    expect(P.archiveColumns(false).map((c: { label: string }) => c.label)).toEqual(['Name', 'Archived', 'Size', 'Images, backups', ''])
    expect(P.archiveColumns(true).map((c: { label: string }) => c.label)).toContain('Owner')
    // Only where the server deletes them by itself (ARCHIVE_KEEP)
    expect(P.archiveColumns(false, true).map((c: { label: string }) => c.label)).toEqual(['Name', 'Archived', 'Size', 'Images, backups', 'Deleted on', ''])
    expect(['', '1', '90'].map(P.keptAs)).toEqual(['kept under Archived', 'kept under Archived for 1 day, then deleted for good', 'kept under Archived for 90 days, then deleted for good'])
    const list = [a({ name: 'none', size: null }), a({ name: 'big', size: 9 }), a({ name: 'small', size: 1 })]
    expect(P.sortRows(list, P.archiveColumns(true), { key: 'Size', desc: true }).map((x: { name: string }) => x.name)).toEqual(['big', 'small', 'none'])
  })
})

describe('the Connect dialog', () => {
  const opts = { user: 'root', keyFile: 'shop.key', origin: 'https://p9m.lvh.me' }
  it('on 443: what it always said', () => {
    expect(P.connectTexts('shop-shell-tcp.lvh.me:443', opts)).toEqual({
      psql: 'psql "host=shop-shell-tcp.lvh.me port=443 sslmode=require user=root dbname=postgres"',
      redis: 'redis-cli -h shop-shell-tcp.lvh.me -p 443 --tls --sni shop-shell-tcp.lvh.me --user root -a <password>',
      'ssh-cmd': 'chmod 600 ~/Downloads/shop.key\nssh -i ~/Downloads/shop.key -o ProxyCommand="openssl s_client -quiet -connect %h:443 -servername %h" root@shop-shell-tcp.lvh.me',
      ssh: 'Host shop-shell-tcp\n  HostName shop-shell-tcp.lvh.me\n  User root\n  IdentityFile ~/Downloads/shop.key\n  ProxyCommand openssl s_client -quiet -connect %h:443 -servername %h',
      'ssh-win-get': 'mkdir -Force "$HOME/.ssh" | Out-Null\niwr -UseBasicParsing https://p9m.lvh.me/assets/p9m-ssh.ps1 -OutFile "$HOME/.ssh/p9m-ssh.ps1"',
      'ssh-win': 'Host shop-shell-tcp\n  HostName shop-shell-tcp.lvh.me\n  User root\n  IdentityFile ~/Downloads/shop.key\n  ProxyCommand powershell -NoProfile -InputFormat None -ExecutionPolicy Bypass -Command "& ~/.ssh/p9m-ssh.ps1 %h"',
      'ssh-win-cmd': 'ssh shop-shell-tcp',
      openssl: 'openssl s_client -quiet -connect shop-shell-tcp.lvh.me:443 -servername shop-shell-tcp.lvh.me',
    })
    expect(P.connectTexts('db-tcp.lvh.me:443', { origin: 'x' })).toMatchObject({
      psql: 'psql "host=db-tcp.lvh.me port=443 sslmode=require user=postgres dbname=postgres"',
      redis: 'redis-cli -h db-tcp.lvh.me -p 443 --tls --sni db-tcp.lvh.me -a <password>',
      'ssh-cmd': 'ssh -o ProxyCommand="openssl s_client -quiet -connect %h:443 -servername %h" <user>@db-tcp.lvh.me',
    })
  })
  it('where everybody has to show a certificate: every command does, from one file', () => {
    const t = P.connectTexts('shop-shell-tcp.lvh.me:443', { ...opts, certificate: true })
    expect(t.openssl).toBe('openssl s_client -quiet -connect shop-shell-tcp.lvh.me:443 -servername shop-shell-tcp.lvh.me -cert ~/client.pem')
    expect(t.ssh).toContain('  ProxyCommand openssl s_client -quiet -connect %h:443 -servername %h -cert ~/client.pem')
    expect(t['ssh-cmd']).toContain('-o ProxyCommand="openssl s_client -quiet -connect %h:443 -servername %h -cert ~/client.pem" root@')
    expect(t.redis).toBe('redis-cli -h shop-shell-tcp.lvh.me -p 443 --tls --sni shop-shell-tcp.lvh.me --cert ~/client.pem --key ~/client.pem --user root -a <password>')
    expect(t.psql).toBe('psql "host=shop-shell-tcp.lvh.me port=443 sslmode=require user=root dbname=postgres sslcert=$HOME/client.pem sslkey=$HOME/client.pem"')
  })
  it('where everybody has to show a certificate, on Windows: the script comes with the one from Windows\' list, by its issuer, and finds it there itself', () => {
    const t = P.connectTexts('shop-shell-tcp.lvh.me:443', { ...opts, certificate: true, issuer: 'CN=Purgatorium p9m.lvh.me 1a2b3c4d' })
    expect(t['ssh-win-get']).toBe(`mkdir -Force "$HOME/.ssh" | Out-Null
$certificate = Get-ChildItem Cert:\\CurrentUser\\My | Where-Object { $_.HasPrivateKey -and $_.Issuer -like 'CN=Purgatorium p9m.lvh.me 1a2b3c4d' } | Sort-Object NotAfter | Select-Object -Last 1
iwr -UseBasicParsing https://p9m.lvh.me/assets/p9m-ssh.ps1 -Certificate $certificate -OutFile "$HOME/.ssh/p9m-ssh.ps1"`)
    expect(t['ssh-win']).toBe(P.connectTexts('shop-shell-tcp.lvh.me:443', opts)['ssh-win'])
    expect(P.connectTexts('shop-shell-tcp.lvh.me:443', { ...opts, certificate: true, issuer: '' })['ssh-win-get']).toContain("-like 'CN=Purgatorium *'")
  })
  it('on another port: every command connects to it, the TLS name stays the name', () => {
    const t = P.connectTexts('shop-shell-tcp.lvh.me:8443', { ...opts, origin: 'https://p9m.lvh.me:8443' })
    expect(JSON.stringify(t)).not.toMatch(/\b443\b/)
    expect(t.psql).toContain('host=shop-shell-tcp.lvh.me port=8443 ')
    expect(t.redis).toContain('-h shop-shell-tcp.lvh.me -p 8443 --tls --sni shop-shell-tcp.lvh.me ')
    for (const k of ['ssh', 'ssh-cmd']) expect(t[k]).toContain('-connect %h:8443 -servername %h')
    expect(t['ssh-win']).toContain('p9m-ssh.ps1 %h -Port 8443"')
    expect(t.ssh).toContain('  HostName shop-shell-tcp.lvh.me\n')
    expect(t.openssl).toBe('openssl s_client -quiet -connect shop-shell-tcp.lvh.me:8443 -servername shop-shell-tcp.lvh.me')
  })
})

describe('several sandboxes of the list at once', () => {
  const list = [{ name: 'p9m-run', status: 'running' }, { name: 'p9m-nap', status: 'exited' }, { name: 'p9m-old', status: 'created' }, { name: 'p9m-deep', status: 'deep_sleep' },
    { name: 'p9m-shut', status: 'exited', locked: { role: 'user' } }, { name: 'p9m-new', status: 'creating' }, { name: 'p9m-up', status: 'starting' }]
  it('each action is for those whose own page offers it', () => {
    const of = (action: string) => P.groupOf(action, list, new Map()).map((n: string) => n.slice(4)).join()
    expect(of('start')).toBe('nap,old,deep')
    expect(of('stop')).toBe('run')
    expect(of('deep-sleep')).toBe('run,nap,old,shut')
    expect(of('delete')).toBe('run,nap,old,deep,shut,up')
  })
  it('one that something runs on already is left out', () => {
    expect(P.groupOf('delete', list.slice(0, 2), new Map([['p9m-run', 'stop']]))).toEqual(['p9m-nap'])
  })
  it('the result: how many went, and each reason once with whom it is about', () => {
    expect(P.groupResult('archived', 2, [])).toBe('2 archived.')
    expect(P.groupResult('woken', 1, [{ name: 'a', message: 'no room' }, { name: 'b', message: 'locked' }, { name: 'c', message: 'no room' }])).toBe('1 woken. a, c: no room b: locked')
    expect(P.groupResult('woken', 0, [{ name: 'a', message: 'no room' }])).toBe('a: no room')
  })
})

describe("a sandbox's title", () => {
  const short = (n: string) => n.replace(/^p9m-/, '')
  const s = { name: 'p9m-k3x9q2', title: '<i>Webáruház</i>', status: 'running' }
  it('stands before its name, as text; without one the name stands alone', () => {
    expect(P.nameHtml(s.name, s.title, short)).toBe('<bdi>&lt;i&gt;Webáruház&lt;/i&gt;</bdi> <span class="muted sbx-id">k3x9q2</span>')
    expect([P.nameHtml(s.name, undefined, short), P.nameText(s.name, undefined, short), P.nameText(s.name, 'Shop', short)]).toEqual(['k3x9q2', 'k3x9q2', 'Shop (k3x9q2)'])
  })
  it('is found by the search and sorted by', () => {
    expect([P.matchesFilter(s, 'webáru'), P.matchesFilter(s, 'k3x9'), P.matchesFilter(s, 'blog')]).toEqual([true, true, false])
    const name = P.sandboxColumns('mine', short)[0]
    expect([name.value(s), name.value({ name: 'p9m-a' })]).toEqual([s.title, 'a'])
  })
  it('is in the heading, and changed on the Details tab', () => {
    const html = P.renderPanel({ ...s, tunnel_urls: [], apps: [] }, { isAdmin: false, me: 'a', shortName: short, tab: 'settings', protocol: 'https:' })
    expect(html).toMatch(/<h1 id="details-title"[^>]*><bdi>&lt;i&gt;Webáruház/)
    expect(html).toContain('data-act="title">Change…')
    expect(html).not.toContain('<i>Webáruház')
  })
  it('is sent by the New dialog only when typed', () => {
    expect([P.newSandboxBody({ title: ' Shop ' }, true, {}), P.newSandboxBody({ title: '  ' }, true, {})]).toEqual([{ create_inner_stack: true, stack_in_background: true, title: 'Shop' }, { create_inner_stack: true, stack_in_background: true }])
  })
})

describe('what the template brings comes after the create', () => {
  const since = '2026-10-04T14:58:30.000Z'
  const html = (starter_stack: object | undefined, status = 'running') => P.renderPanel({ name: 'p9m-a', template: 'claude-code', status, starter_stack, tunnel_urls: [], apps: [] }, ctx)
  it('says so with a stopwatch while it is on its way, and nothing once it is there', () => {
    expect(html({ since, for_s: 90 })).toMatch(/The sandbox is ready\. What the template claude-code brings is still being downloaded[^<]*<span data-since="\d+">1:30</)
    expect(html(undefined)).not.toContain('What the template')
  })
  it('asleep meanwhile: it goes on at the wake; failed: why, as text', () => {
    expect(html({ since, for_s: 90 }, 'exited')).toContain('it goes on when the sandbox wakes')
    expect(html({ since, for_s: 90, error: 'no <b>space</b>' })).toContain('did not start: no &lt;b&gt;space&lt;/b&gt;')
  })
  it('the passing time alone does not draw the page anew', () => {
    const s = (for_s: number, error?: string) => ({ name: 'p9m-a', starter_stack: { since, for_s, began: for_s, error } })
    expect(P.panelKey(s(90))).toBe(P.panelKey(s(95)))
    expect(P.panelKey(s(90))).not.toBe(P.panelKey(s(90, 'x')))
  })
})
