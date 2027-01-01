import { describe, it, expect } from 'vitest'
import { createRequire } from 'module'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { PRIVATE_RANGES } from '../../services/egress/addresses'
const E = createRequire(import.meta.url)('../../ui/egress.js')
const P = createRequire(import.meta.url)('../../ui/panel.js')

const NOW = Date.parse('2026-12-18T12:00:00Z')
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString()
const owner = { name: 'p9m-demo', shortName: (n: string) => n.replace(/^p9m-/, ''), now: NOW }
const OWNER = { change: true, monitor: true, admin: false }
const ADMIN = { change: true, monitor: true, admin: true }
const HOSTILE_REASON = '<img src=x onerror=alert(1)>'
const HOSTILE_HOST = `a"b'c<d>.test`

const npm = { host: 'registry.example.org', count: 12, first: at(60_000), last: at(10_000), needs: 'owner', asked: { reason: 'needed for npm install', by: 'inside', at: at(10_000) } }
const db = { host: '10.2.0.15', port: 5432, count: 3, first: at(300_000), last: at(120_000), needs: 'admin' }
const folded = { host: '*.tracker.test', count: 40, first: at(600_000), last: at(30_000), needs: 'owner', folded: 25 }
const view = (over: Record<string, unknown> = {}) => ({
  filtered: 'yes', mode: 'block', private_open: false,
  base_list: { on: true, entries: ['registry.npmjs.org', 'pypi.org', 'github.com:22'] },
  entries: [
    { host: 'api.stripe.com', port: 443, by_admin: false },
    { host: 'files.example.net', port: 443, until: new Date(NOW + 42 * 60_000).toISOString(), by_admin: false },
    { host: '10.9.9.9', by_admin: true },
  ],
  waiting: [npm, db],
  destinations: [
    { host: 'github.com', port: 443, first: at(9e6), last: at(60_000), connections: 310, sent: 8e6, received: 40e6 },
    { host: '192.168.5.5', port: 5432, first: at(9e6), last: at(60_000), connections: 4, sent: 1000, received: 2000 },
    { host: 'api.anthropic.com', port: 443, first: at(9e6), last: at(60_000), connections: 95, sent: 2e6, received: 10e6 },
  ],
  may: OWNER,
  ...over,
})
/** The HTML without its break points (<wbr> after a host's dots and hyphens), to read it as text */
const plain = (html: string) => html.replace(/<wbr>/g, '')
const tab = (v: Record<string, unknown>, ctx: Record<string, unknown> = {}) => plain(E.egressTab(v, { ...owner, ...ctx }))
/** The waiting line of one host, as HTML */
const lineOf = (html: string, host: string) => {
  const line = (html.match(/<tr[^>]*data-egress-line[^>]*>[\s\S]*?<\/tr>/g) ?? []).find(l => l.slice(l.indexOf('>')).includes(host))
  if (!line) throw new Error(`no line for ${host}`)
  return line
}
const acts = (html: string) => [...html.matchAll(/data-egress-act="([a-z-]+)"/g)].map(m => m[1])

describe('the mode switch', () => {
  const css = fs.readFileSync(path.join(__dirname, '../../ui/style.css'), 'utf8')
  it('says that it is the mode, and marks the one the sandbox is in', () => {
    for (const mode of ['block', 'monitor']) {
      const html = tab(view({ mode }))
      expect(html).toMatch(/Mode:<\/span> <span class="mode-switch egress-mode"/)
      expect([...html.matchAll(/aria-pressed="(true|false)" data-egress-act="mode" data-mode="([a-z]+)"/g)].map(m => [m[2], m[1]]))
        .toEqual([['block', String(mode === 'block')], ['monitor', String(mode === 'monitor')]])
    }
  })
  it('does not offer the one that is on for a click: no hand over it, and a mark that is not only a colour', () => {
    expect(css).toMatch(/\.mode-switch button\[aria-pressed="true"\] \{[^}]*cursor: default/)
    expect(css).toMatch(/\.egress-mode button\[aria-pressed="true"\]::before \{ content: "✓ "/)
  })
})

describe('the Outgoing tab, as the spec sketches it', () => {
  it('a waiting line: its count, when, Allow, 1 hour and Refuse, and the reason with where it was asked', () => {
    const html = tab(view())
    const line = lineOf(html, 'registry.example.org')
    expect(line).toContain('12×')
    expect(line).toContain('just now')
    expect(acts(line)).toEqual(['allow', 'hour', 'refuse'])
    expect(line).toMatch(/>Allow</)
    expect(line).toMatch(/>1 hour</)
    expect(line).toMatch(/>Refuse</)
    expect(line).toContain('asked from inside the sandbox: “needed for npm install”')
    expect(html).toContain('Waiting (2)')
    expect(lineOf(html, '10.2.0.15')).toContain('2 min ago')
  })
  it('asked over the API says so', () => {
    const html = tab(view({ waiting: [{ ...npm, asked: { ...npm.asked, by: 'api' } }] }))
    expect(html).toContain('asked over the API: “needed for npm install”')
  })
  it("needs: 'admin': an owner reads \"needs an admin\" and gets Ask, never Allow; an admin gets Allow", () => {
    const own = lineOf(tab(view()), '10.2.0.15')
    expect(own).toContain('needs an admin')
    expect(acts(own)).toEqual(['ask', 'refuse'])
    expect(own).toMatch(/>Ask</)
    const adm = lineOf(tab(view({ may: ADMIN })), '10.2.0.15')
    expect(adm).not.toContain('needs an admin')
    expect(acts(adm)).toEqual(['allow', 'hour', 'refuse'])
  })
  it('Ask opens nothing: it tells the owner to ask their admin', () => {
    expect(E.ASK_TEXT).toMatch(/Only an admin can allow this address/)
    expect(E.ASK_TEXT).toMatch(/[Aa]sk your admin/)
  })
  it('a name without a port shows none; one with a port shows it', () => {
    const html = tab(view())
    expect(lineOf(html, 'registry.example.org')).not.toMatch(/registry\.example\.org:/)
    expect(lineOf(html, 'registry.example.org')).not.toContain('undefined')
    expect(lineOf(html, '10.2.0.15')).toContain('10.2.0.15:5432')
  })
  it("Allow on a name without a port: the dialog asks for the port, 443 chosen; with a port: none to fill", () => {
    const free = E.allowDialog({ host: 'registry.example.org' })
    expect([...free.matchAll(/name="port" value="(\w+)"( checked)?/g)].map(m => m[1] + (m[2] ?? ''))).toEqual(['443 checked', '80', 'both', 'other'])
    expect(E.allowDialog(null)).toMatch(/name="port" value="443" checked/)
    expect(free).toContain('registry.example.org')
    const fixed = E.allowDialog({ host: '10.2.0.15', port: 5432 })
    expect(fixed).not.toMatch(/name="port"[^>]*type="number"|type="number"[^>]*name="port"/)
    expect(fixed).toContain('10.2.0.15:5432')
    // 1 hour opens the same dialog with that chosen
    expect(E.allowDialog({ host: 'a.test' }, { hour: true })).toMatch(/value="1h" checked/)
    expect(E.allowDialog({ host: 'a.test' })).toMatch(/value="" checked/)
    // + Add: the host to type
    expect(E.allowDialog(null)).toMatch(/<input[^>]*name="host"[^>]*required/)
  })
  // M2: an admin's entry for a name opens whatever private address it resolves to, now or later, on that port
  it("the admin's Allow on a waiting name that needs an admin goes through the dialog, which says what the name opens", () => {
    const db = { host: 'db.corp.example', port: 5432, count: 3, first: at(1000), last: at(10), needs: 'admin' }
    const line = lineOf(tab(view({ waiting: [db], may: ADMIN })), 'db.corp.example')
    expect(line).toMatch(/data-egress-act="allow"[^>]*data-confirm="name"/)
    const dialog = plain(E.allowDialog({ host: 'db.corp.example', port: 5432 }, { privateName: true }))
    expect(dialog).toMatch(/opens whatever private address this name resolves to, now or later, on this port/)
    expect(plain(E.allowDialog({ host: 'db.corp.example', port: 5432 }))).not.toMatch(/whatever private address/)
    // An address, a line an owner may allow, or the owner's own view: no such note
    const ip = lineOf(tab(view({ waiting: [{ ...db, host: '10.2.0.15' }], may: ADMIN })), '10.2.0.15')
    expect(ip).not.toContain('data-confirm')
    const pub = lineOf(tab(view({ waiting: [{ ...db, needs: 'owner' }], may: ADMIN })), 'db.corp.example')
    expect(pub).not.toContain('data-confirm')
  })
  it('the dialog\'s fields read back as the entry POST sends', () => {
    expect(E.allowBody({ host: 'registry.example.org', port: '443', port_other: '', for: '' })).toEqual({ entries: [{ host: 'registry.example.org', port: 443 }] })
    expect(E.allowBody({ host: 'registry.example.org', port: '', for: '' })).toEqual({ entries: [{ host: 'registry.example.org', port: 443 }] })
    expect(E.allowBody({ host: 'registry.example.org', port: '80', port_other: '' })).toEqual({ entries: [{ host: 'registry.example.org', port: 80 }] })
    expect(E.allowBody({ host: 'registry.example.org', port: 'both', port_other: '' })).toEqual({ entries: [{ host: 'registry.example.org' }] })
    expect(E.allowBody({ host: 'registry.example.org', port: 'other', port_other: '8443' })).toEqual({ entries: [{ host: 'registry.example.org', port: 8443 }] })
    expect(E.allowBody({ host: 'registry.example.org', port: '443', port_other: '8443' })).toEqual({ entries: [{ host: 'registry.example.org', port: 443 }] })
    expect(E.allowBody({ host: 'registry.example.org', port: 'other', port_other: '' })).toEqual({ error: 'The port is a number from 1 to 65535' })
    expect(E.allowBody({ host: ' a.test ', port: '8443', for: '1h' })).toEqual({ entries: [{ host: 'a.test', port: 8443 }], for: '1h' })
    expect(E.allowBody({ host: 'a.test', port: 'x' })).toEqual({ error: 'The port is a number from 1 to 65535' })
    expect(E.allowBody({ host: '  ', port: '' })).toEqual({ error: 'Give a name, an address or a range' })
  })
  it('a folded line shows its count and how many names, and no Allow', () => {
    const line = lineOf(tab(view({ waiting: [folded] })), '*.tracker.test')
    expect(line).toContain('40×')
    expect(line).toContain('25 names')
    expect(acts(line)).toEqual(['refuse'])
  })
  it('a hostile reason and a host with quotes come out escaped, in text and in attributes', () => {
    const line = { ...npm, host: HOSTILE_HOST, asked: { reason: HOSTILE_REASON, by: 'api', at: at(1000) } }
    for (const may of [OWNER, ADMIN]) {
      const html = tab(view({ waiting: [line], entries: [{ host: HOSTILE_HOST, by_admin: false }], destinations: [{ host: HOSTILE_HOST, port: 443, first: at(1), last: at(1), connections: 1, sent: 1, received: 1 }], mode: 'monitor', may }))
      expect(html).not.toContain('<img')
      expect(html).not.toContain(HOSTILE_HOST)
      expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
      expect(html).toContain('a&quot;b&#39;c&lt;d&gt;.test')
      // Every attribute value is closed where it should be: no quote from the sandbox ends one early
      for (const m of html.matchAll(/data-host="([^"]*)"/g)) expect(m[1]).toBe('a&quot;b&#39;c&lt;d&gt;.test')
    }
    expect(E.allowDialog({ host: HOSTILE_HOST })).not.toContain(HOSTILE_HOST)
    expect(plain(E.listDialog({ allow: [{ host: HOSTILE_HOST, port: 443 }], admin: [{ host: HOSTILE_HOST }], refused: [] }))).not.toContain(HOSTILE_HOST)
  })
  it('a reason is cut at 200 characters', () => {
    const long = 'x'.repeat(500)
    const html = tab(view({ waiting: [{ ...npm, asked: { reason: long, by: 'inside', at: at(1) } }] }))
    expect(html).toContain(`“${'x'.repeat(200)}…”`)
    expect(html).not.toContain('x'.repeat(201))
  })
  it('the allowed entries: until removed, minutes left, and an admin\'s only as "by an admin", removed only by an admin', () => {
    const html = tab(view())
    expect(html).toMatch(/api\.stripe\.com:443[\s\S]*?until removed/)
    expect(html).toMatch(/files\.example\.net:443[\s\S]*?42 minutes left/)
    expect(html).toMatch(/10\.9\.9\.9[\s\S]*?by an admin/)
    const removes = (h: string) => [...h.matchAll(/data-egress-act="remove" data-host="([^"]*)"/g)].map(m => m[1])
    expect(removes(html)).toEqual(['api.stripe.com', 'files.example.net'])
    expect(removes(tab(view({ may: ADMIN })))).toEqual(['api.stripe.com', 'files.example.net', '10.9.9.9'])
  })
  it('a ping entry: ping and its host, no ports, by an admin; Remove for an admin only, naming it ping', () => {
    const v = view({ entries: [{ host: 'prog.hu', by_admin: false }, { host: 'prog.hu', ping: true, by_admin: true }] })
    const html = tab(v)
    expect(html).toContain('<code>ping prog.hu</code></td>')
    expect(html).toMatch(/<code>prog\.hu<\/code> <span class="muted">ports 80 and 443<\/span>/)
    const removes = (h: string) => [...h.matchAll(/data-egress-act="remove" data-host="([^"]*)"( data-ping="true")?/g)].map(m => m[1] + (m[2] ? ' ping' : ''))
    expect(removes(html)).toEqual(['prog.hu'])
    expect(removes(tab({ ...v, may: ADMIN }))).toEqual(['prog.hu', 'prog.hu ping'])
    // Each its own key: a poll, a redraw's focus
    expect(E.shapeOf(v)).not.toBe(E.shapeOf({ ...v, entries: [v.entries[0], { ...v.entries[1], ping: undefined }] }))
    expect(E.controlKey({ egressAct: 'remove', host: 'prog.hu' })).not.toBe(E.controlKey({ egressAct: 'remove', host: 'prog.hu', ping: 'true' }))
  })
  it('+ Add: an admin may make it a ping entry (no port); an owner is not offered it', () => {
    expect(E.allowDialog(null, { admin: true })).toMatch(/<input type="checkbox" name="ping" value="true">/)
    expect(E.allowDialog(null)).not.toContain('name="ping"')
    expect(E.allowDialog({ host: 'a.test' }, { admin: true })).not.toContain('name="ping"')
    expect(E.allowBody({ host: 'Prog.hu', port: '', ping: 'true', for: '1h' })).toEqual({ entries: [{ host: 'Prog.hu', ping: true }], for: '1h' })
    expect(E.allowBody({ host: 'prog.hu', port: '443', ping: 'true' })).toEqual({ entries: [{ host: 'prog.hu', ping: true }] })
    expect(E.allowBody({ host: 'prog.hu', port: 'other', port_other: '8443', ping: 'true' })).toEqual({ error: 'Ping has no port: leave the port empty' })
  })
  it('the base list: its size, on or off, the entries to show, a switch', () => {
    const html = tab(view())
    expect(html).toContain('Base list (3)')
    expect(html).toMatch(/Base list \(3\)[\s\S]*?\bon\b/)
    expect(html).toContain('github.com:22')
    expect(acts(html)).toContain('base')
    expect(tab(view({ base_list: { on: false, entries: ['pypi.org'] } }))).toMatch(/Base list \(1\)[\s\S]*?\boff\b/)
  })
  it('where it talked to: connections and data', () => {
    const html = tab(view())
    expect(html).toMatch(/github\.com:443[\s\S]*?310 connections[\s\S]*?48 MB/)
  })
  it('block mode hides Make these the allow list; monitor mode shows it', () => {
    expect(tab(view())).not.toContain('Make these the allow list')
    expect(acts(tab(view()))).not.toContain('make-list')
    const html = tab(view({ mode: 'monitor' }))
    expect(html).toContain('Make these the allow list')
    expect(acts(html)).toContain('make-list')
  })
  it("the browser's private ranges are the server's", () => {
    expect(E.PRIVATE_RANGES).toEqual(PRIVATE_RANGES)
    expect(['10.1.2.3', '172.31.255.255', '192.168.0.0/24', '100.64.0.1', '127.0.0.1', '169.254.169.254'].filter(E.isPrivate)).toHaveLength(6)
    expect(['172.32.0.1', '8.8.8.8', 'github.com', '100.128.0.1', '300.1.1.1'].filter(E.isPrivate)).toEqual([])
  })
  it('Make these the allow list lists the entries before it saves; for an owner what needs an admin apart', () => {
    // 203.0.113.9:5432 is public, but the waiting list says only an admin can open it (the host's own address)
    const v = view({ mode: 'monitor', waiting: [{ host: '203.0.113.9', port: 5432, count: 1, first: at(1), last: at(1), needs: 'admin' }],
      destinations: [...view().destinations, { host: '203.0.113.9', port: 5432, first: at(1), last: at(1), connections: 1, sent: 1, received: 1 }] })
    expect(E.listPlan(v)).toEqual({ allow: [{ host: 'github.com', port: 443 }, { host: 'api.anthropic.com', port: 443 }], admin: [{ host: '192.168.5.5', port: 5432 }, { host: '203.0.113.9', port: 5432 }], refused: [] })
    expect(E.listPlan({ ...v, may: ADMIN }).admin).toEqual([])
    expect(E.listPlan({ ...v, may: ADMIN }).allow).toHaveLength(4)
    const dlg = plain(E.listDialog(E.listPlan(v)))
    expect(dlg).toMatch(/will be allowed[\s\S]*github\.com:443[\s\S]*api\.anthropic\.com:443[\s\S]*needs an admin[\s\S]*192\.168\.5\.5:5432[\s\S]*203\.0\.113\.9:5432/)
    expect(dlg).toMatch(/switches to block/i)
    expect(dlg).toContain('the mode stays')
  })
  it('Make these the allow list leaves out what was refused by hand, an admin too, and says so', () => {
    const to = (host: string, port = 443) => ({ host, port, first: at(1), last: at(1), connections: 1, sent: 1, received: 1 })
    const no = (host: string, over: Record<string, unknown> = {}) => ({ host, at: at(1), count: 0, needs: 'owner', ...over })
    const v = view({ mode: 'monitor', waiting: [], entries: [{ host: 'ok.ads.test', port: 443, by_admin: false }],
      refused: [no('exact.test', { port: 443 }), no('port.test', { port: 22 }), no('lookup.test'), no('*.ads.test', { folded: 21 }), no('198.51.100.0/24'), no('10.3.0.1', { port: 443, needs: 'admin' })],
      destinations: ['exact.test', 'port.test', 'lookup.test', 'a.ads.test', 'ok.ads.test', 'ads.test', 'badads.test', '198.51.100.7', '198.51.101.7', '10.3.0.1'].map(h => to(h)) })
    for (const may of [OWNER, ADMIN]) {
      const plan = E.listPlan({ ...v, may })
      expect(plan.allow.map((t: { host: string }) => t.host)).toEqual(['port.test', 'ok.ads.test', 'ads.test', 'badads.test', '198.51.101.7'])
      expect(plan.refused.map((t: { host: string }) => t.host)).toEqual(['exact.test', 'lookup.test', 'a.ads.test', '198.51.100.7', '10.3.0.1'])
      expect(plan.admin).toEqual([])
      expect(plain(E.listDialog(plan))).toMatch(/will be allowed[\s\S]*port\.test:443[\s\S]*refused by hand, left out[\s\S]*exact\.test:443[\s\S]*10\.3\.0\.1:443/)
    }
    expect(E.listDialog({ allow: [], admin: [], refused: [] })).not.toContain('refused by hand')
    expect(plain(E.listDialog({ allow: [], admin: [], refused: [to(HOSTILE_HOST)] }))).not.toContain(HOSTILE_HOST)
  })
  it('Make these the allow list: a name allowed already stays under a wider refusal; one refused as private does not', () => {
    const to = (host: string, port = 443) => ({ host, port, first: at(1), last: at(1), connections: 1, sent: 1, received: 1 })
    const no = (host: string, over: Record<string, unknown> = {}) => ({ host, at: at(1), count: 0, needs: 'owner', ...over })
    const plan = (over: Record<string, unknown>) => {
      const p = E.listPlan(view({ mode: 'monitor', waiting: [], entries: [], base_list: { on: false, entries: [] }, ...over }))
      return [p.allow, p.refused].map(l => l.map((t: { host: string; port: number }) => `${t.host}:${t.port}`))
    }
    // An owner's entry, then refused as private: allowing it would open what only an admin may, and forget the refusal
    for (const may of [OWNER, ADMIN]) for (const refused of [no('db.corp.test', { port: 443, needs: 'admin' }), no('db.corp.test', { needs: 'admin' })]) {
      expect(plan({ may, entries: [{ host: 'db.corp.test', port: 443, by_admin: false }], refused: [refused], destinations: [to('db.corp.test')] })).toEqual([[], ['db.corp.test:443']])
    }
    // An entry without a port is 80 and 443, no other; a wildcard entry covers the names under it, a ping entry none
    const ads = { refused: [no('*.ads.test', { folded: 21 })] }
    expect(plan({ ...ads, entries: [{ host: 'ok.ads.test', by_admin: false }], destinations: [to('ok.ads.test'), to('ok.ads.test', 80), to('ok.ads.test', 8443)] })).toEqual([['ok.ads.test:443', 'ok.ads.test:80'], ['ok.ads.test:8443']])
    expect(plan({ ...ads, entries: [{ host: '*.cdn.ads.test', port: 443, by_admin: false }, { host: 'p.ads.test', ping: true, by_admin: true }], destinations: [to('a.cdn.ads.test'), to('p.ads.test')] })).toEqual([['a.cdn.ads.test:443'], ['p.ads.test:443']])
    // The base list, while it is on
    const base = { ...ads, destinations: [to('b.ads.test'), to('c.ads.test', 22), to('c.ads.test')] }
    expect(plan({ ...base, base_list: { on: true, entries: ['b.ads.test', 'c.ads.test:22'] } })).toEqual([['b.ads.test:443', 'c.ads.test:22'], ['c.ads.test:443']])
    expect(plan({ ...base, base_list: { on: false, entries: ['b.ads.test', 'c.ads.test:22'] } })[0]).toEqual([])
  })
  it('the mode: a switch with words, Monitor only where it may be chosen', () => {
    const html = tab(view())
    expect(html).toMatch(/<button[^>]*aria-pressed="true"[^>]*data-mode="block"[^>]*>Block<\/button>/)
    expect(html).toMatch(/<button[^>]*aria-pressed="false"[^>]*data-mode="monitor"[^>]*>Monitor<\/button>/)
    expect(html).toContain('only what is allowed gets out')
    const no = tab(view({ may: { ...OWNER, monitor: false } }))
    expect(no).toMatch(/<button[^>]*data-mode="monitor"[^>]*disabled/)
    expect(no).toContain('Only an admin can switch it to monitor mode')
    expect(tab(view({ mode: 'monitor' }))).toContain('every connection gets out but to private addresses')
  })
  it('private open: the admin switches it, an owner reads it', () => {
    const v = view({ mode: 'monitor', private_open: true })
    expect(acts(tab(v))).not.toContain('private')
    expect(tab(v)).toContain('Private addresses are open too (set by an admin)')
    expect(acts(tab({ ...v, may: ADMIN }))).toContain('private')
    expect(acts(tab(view({ may: ADMIN })))).not.toContain('private')
  })
  it('read only (no right to change): no buttons at all', () => {
    expect(acts(tab(view({ mode: 'monitor', may: { change: false, monitor: false, admin: false } })))).toEqual([])
  })
  for (const f of ['no-gateway', 'off', 'not-yet', 'runtime']) {
    it(`filtered: ${f} says why in a sentence, and nothing suggests filtering`, () => {
      const html = tab(view({ filtered: f, mode: 'monitor' }))
      expect(E.FILTERED[f]).toMatch(/not filtered|everything gets out/i)
      expect(html).toContain(P.esc(E.FILTERED[f]))
      expect(html).not.toMatch(/data-mode=|Waiting \(|Make these the allow list|Where it talked to/)
      expect(acts(html)).toEqual([])
    })
  }
  it('filtered: off, for an admin: why it is off (off_why, which the server gives an admin only) after the sentence', () => {
    const html = tab(view({ filtered: 'off', may: ADMIN, off_why: 'EGRESS_FIREWALL=off in .env <x>.' }))
    expect(html).toContain(`<p class="egress-off">${P.esc(E.FILTERED.off)} EGRESS_FIREWALL=off in .env &lt;x&gt;.</p>`)
  })
  it("filtered: off, for an owner (no off_why): the plain sentence, nothing of the server's", () => {
    expect(tab(view({ filtered: 'off' }))).toContain(`<p class="egress-off">${P.esc(E.FILTERED.off)}</p>`)
  })
  describe('Firewall off: the admin only', () => {
    const gatewayButton = (html: string) => /<button[^>]*data-egress-act="gateway"[^>]*>[^<]*<\/button>/.exec(html)?.[0] ?? null
    it('filtered: the admin gets Firewall off; an owner and a read-only view do not', () => {
      expect(gatewayButton(tab(view({ may: ADMIN })))).toMatch(/data-on="false"[^>]*>Firewall off</)
      expect(gatewayButton(tab(view()))).toBeNull()
      expect(gatewayButton(tab(view({ may: { change: false, monitor: false, admin: false } })))).toBeNull()
    })
    it('says, by the button and in monitor mode, that UDP never gets out through the firewall, ping only where an admin allowed it', () => {
      expect(tab(view({ may: ADMIN }))).toContain('<h3>Firewall</h3><p class="muted">UDP (other than DNS) never gets out through the firewall, ping only to what an admin allowed ping to.')
      expect(tab(view({ mode: 'monitor' }))).toContain('Ping gets out only to what an admin allowed ping to, UDP (other than DNS) never, in either mode.')
    })
    it("no-gateway: the admin gets Firewall on; an owner does not; other unfiltered states give neither", () => {
      expect(gatewayButton(tab(view({ filtered: 'no-gateway', may: ADMIN })))).toMatch(/data-on="true"[^>]*>Firewall on</)
      expect(gatewayButton(tab(view({ filtered: 'no-gateway' })))).toBeNull()
      for (const f of ['off', 'not-yet', 'runtime']) expect(gatewayButton(tab(view({ filtered: f, may: ADMIN }))), f).toBeNull()
    })
    it('while it is under way (it takes as long as a restart): the button says so and cannot be pressed again', () => {
      const off = gatewayButton(tab(view({ may: ADMIN }), { busy: 'gateway-off' }))
      expect(off).toMatch(/disabled[^>]*>Turning its firewall off…</)
      const on = gatewayButton(tab(view({ filtered: 'no-gateway', may: ADMIN }), { busy: 'gateway-on' }))
      expect(on).toMatch(/disabled[^>]*>Turning its firewall on…</)
      expect(E.gatewayConfirm('demo', false).busy).toBe('Turning its firewall off…')
      expect(E.gatewayConfirm('demo', true).busy).toBe('Turning its firewall on…')
      // Another action under way (a start): not this button's
      expect(gatewayButton(tab(view({ may: ADMIN }), { busy: 'start' }))).not.toMatch(/disabled/)
    })
    it('the confirmation names what is lost, and that its containers are made anew', () => {
      const off = E.gatewayConfirm('demo', false)
      expect(off.ok).toBe('Firewall off')
      for (const lost of [/not filtered/, /where it talked to/i, /waits?\b.*mean/i, /made anew/, /running programs stop/]) expect(off.text).toMatch(lost)
      expect(off.text).toContain('demo')
      const on = E.gatewayConfirm('demo', true)
      expect(on.ok).toBe('Firewall on')
      for (const said of [/rules/, /made anew/, /running programs stop/]) expect(on.text).toMatch(said)
    })
  })
  it('every filtered value has its own sentence', () => {
    expect(Object.keys(E.FILTERED).sort()).toEqual(['no-gateway', 'not-yet', 'off', 'runtime'])
    expect(new Set(Object.values(E.FILTERED)).size).toBe(4)
  })
  it('an error (the damaged settings\' 503) and a warning are shown as text, escaped', () => {
    const html = tab(view(), { error: 'The outgoing traffic settings are damaged <b>x</b>', warning: 'saved, the gateway <i>later</i>' })
    expect(html).toMatch(/<p class="error"[^>]*role="alert"[^>]*>⚠ The outgoing traffic settings are damaged &lt;b&gt;x&lt;\/b&gt;<\/p>/)
    expect(html).toContain('saved, the gateway &lt;i&gt;later&lt;/i&gt;')
  })
  it('nothing waits, nothing allowed: plain words', () => {
    const html = tab(view({ waiting: [], entries: [], destinations: [] }))
    expect(html).toContain('Nothing waits')
    expect(html).toContain('Nothing allowed here yet')
  })
})

describe('the refused ones', () => {
  const nag = { host: 'nag.example.org', port: 443, at: at(2 * 86_400_000), count: 41, last: at(300_000), needs: 'owner' }
  const quiet = { host: 'quiet.example.org', at: at(9 * 86_400_000), count: 0, needs: 'owner' }
  const priv = { ...nag, host: '10.3.0.1', needs: 'admin' }
  const ads = { ...quiet, host: '*.ads.test', folded: 30 }
  const v = (over: Record<string, unknown> = {}) => view({ refused: [nag, quiet, priv, ads], ...over })
  it('a section of their own: when refused, how often and when last tried, Allow, 1 hour and Remove', () => {
    const html = tab(v())
    expect(html).toContain('Waiting (2)')
    expect(html).toContain('<h3>Refused (4)</h3>')
    expect(html.indexOf('Refused (4)')).toBeGreaterThan(html.indexOf('Waiting (2)'))
    const line = lineOf(html, 'nag.example.org')
    expect(line).toContain('refused 2 d ago')
    expect(line).toContain('41× since')
    expect(line).toContain('5 min ago')
    expect(acts(line)).toEqual(['allow', 'hour', 'unrefuse'])
    expect(line).toMatch(/data-egress-act="unrefuse" data-host="nag\.example\.org" data-port="443" aria-label="Forget the refusal of nag\.example\.org:443">Remove</)
    expect(html).toContain('aria-label="Remove api.stripe.com:443 from allowed">Remove<')
    expect(lineOf(html, 'quiet.example.org')).toContain('not tried since')
  })
  it('as in Waiting: what needs an admin has no Allow for an owner, a folded one for nobody; a token nothing', () => {
    expect(acts(lineOf(tab(v()), '10.3.0.1'))).toEqual(['unrefuse'])
    expect(lineOf(tab(v()), '10.3.0.1')).toContain('needs an admin')
    expect(acts(lineOf(tab(v({ may: ADMIN })), '10.3.0.1'))).toEqual(['allow', 'hour', 'unrefuse'])
    expect(lineOf(tab(v({ refused: [{ ...priv, host: 'db.corp.example' }], may: ADMIN })), 'db.corp.example')).toContain('data-confirm="name"')
    for (const may of [OWNER, ADMIN]) expect(acts(lineOf(tab(v({ may })), '*.ads.test'))).toEqual(['unrefuse'])
    expect(acts(tab(v({ may: { change: false, monitor: false, admin: false } })))).toEqual([])
  })
  it('none: no section; monitor mode says that they get out', () => {
    expect(tab(view())).not.toContain('Refused (')
    expect(tab(view({ refused: [] }))).not.toContain('Refused (')
    expect(tab(v())).not.toContain('Monitor mode lets them out')
    expect(tab(v({ mode: 'monitor' }))).toContain('Monitor mode lets them out')
  })
  it('escaped, on the tab and on the admin\'s page', () => {
    const bad = { ...nag, host: HOSTILE_HOST, count: '<b>', at: '<i>', last: '<u>' }
    for (const html of [tab(v({ refused: [bad] })), plain(E.adminWaiting({ waiting: [], more: false, refused: [{ sandbox: 'p9m-shop', owner: '<s>', ...bad }], refused_more: false }, owner))]) {
      expect(html).not.toContain(HOSTILE_HOST)
      expect(html).not.toMatch(/<b>|<i>|<u>|<s>/)
      expect(html).toContain('data-host="a&quot;b&#39;c&lt;d&gt;.test"')
      expect(html).toContain('aria-label="Forget the refusal of a&quot;b&#39;c&lt;d&gt;.test:443"')
    }
  })
  it('a poll changes the numbers in place; a line more, or one that now needs an admin, is a new shape', () => {
    expect(E.shapeOf(v({ refused: [{ ...nag, count: 42, last: at(0) }] }))).toBe(E.shapeOf(v({ refused: [nag] })))
    expect(E.shapeOf(v({ refused: [{ ...nag, needs: 'admin' }] }))).not.toBe(E.shapeOf(v({ refused: [nag] })))
    expect(E.shapeOf(v({ refused: [] }))).not.toBe(E.shapeOf(v({ refused: [nag] })))
    const keys = (h: string) => [...h.matchAll(/data-egress-live="([^"]*)"/g)].map(m => m[1])
    expect(keys(tab(v({ refused: [quiet] })))).toEqual(keys(tab(v({ refused: [{ ...quiet, count: 1, last: at(0) }] }))))
  })
  it("the admin's page: those of every sandbox, under what waits, each acting on its own sandbox", () => {
    const w = { waiting: [], more: false, refused: [{ sandbox: 'p9m-shop', owner: 'ann@x.test', ...priv }, { sandbox: 'p9m-x"><b>', owner: 'a', ...nag }], refused_more: true }
    const html = plain(E.adminWaiting(w, owner))
    expect(html).toContain('Refused (2)')
    const line = lineOf(html, '10.3.0.1')
    expect(line).toContain('shop')
    expect(acts(line)).toEqual(['allow', 'hour', 'unrefuse'])
    expect(line.match(/data-sandbox="p9m-shop"/g)).toHaveLength(3)
    expect(line).toContain('41× since')
    expect(acts(lineOf(html, 'nag.example.org'))).toEqual([])
    expect(html).toContain('Only the newest 1000 are shown')
    expect(plain(E.adminWaiting({ waiting: [], more: false }, owner))).not.toContain('Refused (')
  })
})

describe('the clicks (ui/app.js egressAct)', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'ui/app.js'), 'utf8').replace(/\r\n/g, '\n')
  const from = src.indexOf('async function egressAct(')
  const code = `${/^const egressPath = .*$/m.exec(src)![0]}\n${src.slice(from, src.indexOf('\n}\n', from) + 2)}\negressAct`
  const click = async (dataset: Record<string, string>, view = 'panel') => {
    const calls: unknown[] = []
    const act = vm.runInNewContext(code, { view, P9mEgress: E, loadEgress: async () => {}, loadEgressSettings: async () => {},
      api: async (p: string, o: { method: string; body: string }) => { calls.push([o.method, p, JSON.parse(o.body)]); return {} } })
    await act({ dataset }, view === 'egress' ? null : 'p9m-demo')
    return calls
  }
  it('Remove on a refused line: DELETE refuse, of its own sandbox on the admin\'s page; Refuse and an entry\'s Remove as before', async () => {
    const t = { host: 'nag.example.org', port: '443' }, body = { host: 'nag.example.org', port: 443 }
    expect(await click({ egressAct: 'unrefuse', ...t })).toEqual([['DELETE', '/sandboxes/p9m-demo/egress/refuse', body]])
    expect(await click({ egressAct: 'unrefuse', sandbox: 'p9m-shop', ...t }, 'egress')).toEqual([['DELETE', '/sandboxes/p9m-shop/egress/refuse', body]])
    expect(await click({ egressAct: 'refuse', ...t })).toEqual([['POST', '/sandboxes/p9m-demo/egress/refuse', body]])
    expect(await click({ egressAct: 'remove', ...t })).toEqual([['DELETE', '/sandboxes/p9m-demo/egress/entries', body]])
  })
})

describe('a refused name lookup on the waiting list', () => {
  it('a line that was an entry says so', () => {
    const line = (was: string) => plain(lineOf(tab(view({ waiting: [{ host: 'old.example', port: 443, count: 0, first: at(1), last: at(1), needs: 'owner', was }] })), 'old.example'))
    expect(line('removed')).toContain('removed: it was allowed before')
    expect(line('expired')).toContain('its hour is over: it was allowed before')
    expect(line('<b>')).not.toContain('allowed before')
  })
  it('a name without a port says what allowing it lets out: connections on the port chosen, not ping', () => {
    const lookup = { host: 'prog.hu', count: 4, first: at(60_000), last: at(60_000), needs: 'owner' }
    const line = lineOf(tab(view({ waiting: [lookup, db, folded] })), 'prog.hu')
    expect(line).toContain('name lookup refused: allowing it lets connections to prog.hu out, on the port you choose')
    expect(acts(line)).toEqual(['allow', 'hour', 'refuse'])
  })
  it('not on a line with a port, an address, a folded pattern', () => {
    const html = tab(view({ waiting: [db, folded, { ...db, host: '203.0.113.5', port: undefined, needs: 'owner' }] }))
    expect(html).not.toContain('name lookup refused')
  })
  it('the name comes out escaped', () => {
    const html = tab(view({ waiting: [{ host: HOSTILE_HOST, count: 1, first: at(1), last: at(1), needs: 'owner' }] }))
    expect(html).toContain('connections to a&quot;b&#39;c&lt;d&gt;.test out')
    expect(html).not.toContain('<d>')
  })
})

describe('what the firewall dropped', () => {
  const ping = { protocol: 'icmp', address: '94.199.48.135', names: ['prog.hu'], count: 12, last: at(180_000) }
  const udp = { protocol: 'udp', address: '198.51.100.2', port: 9999, count: 1, last: at(5_000) }
  const gre = { protocol: 'other', address: '203.0.113.9', count: 3, last: at(2 * 3600_000) }
  const section = (html: string) => {
    const m = /<h3>Dropped by the firewall \(24 hours\)<\/h3>[\s\S]*?(?=<h3>|<\/div>$)/.exec(html)
    if (!m) throw new Error('no section')
    return m[0]
  }
  it('after Where it talked to, one line each: what, where (the names, the address), how often, when', () => {
    const html = tab(view({ dropped: [udp, ping, gre] }))
    expect(html.indexOf('Dropped by the firewall (24 hours)')).toBeGreaterThan(html.indexOf('Where it talked to'))
    const s = section(html)
    expect(s).toContain('ping → prog.hu (94.199.48.135)')
    expect(s).toContain('12×')
    expect(s).toContain('3 min ago')
    expect(s).toContain('UDP port 9999 → 198.51.100.2')
    expect(s).toContain('another protocol → 203.0.113.9')
    expect(s).toContain('2 h ago')
  })
  it('says ping passes only where an admin allowed it, UDP never; an owner gets no button', () => {
    const s = section(tab(view({ dropped: [ping, udp] })))
    expect(s).toContain('Ping passes the firewall only to what an admin allowed ping to; UDP (other than DNS) and other protocols never pass, in either mode.')
    expect(s).toContain('Only an admin can allow ping, or turn the firewall off for a sandbox that needs UDP.')
    expect(acts(s)).toEqual([])
    expect(acts(section(tab(view({ dropped: [ping], may: { change: false, monitor: false, admin: false } }))))).toEqual([])
  })
  it('an admin gets Allow ping on a ping line (its names, else its address), and is pointed at Firewall off for UDP', () => {
    const adm = section(tab(view({ dropped: [ping, udp, gre, { ...ping, address: '1.1.1.1', names: undefined }], may: ADMIN })))
    expect(acts(adm)).toEqual(['to-firewall', 'ping', 'ping'])
    expect(adm).toMatch(/<button[^>]*data-egress-act="ping" data-names="prog\.hu"[^>]*>Allow ping<\/button>/)
    expect(adm).toMatch(/<button[^>]*data-egress-act="ping" data-names="1\.1\.1\.1"[^>]*>Allow ping<\/button>/)
    expect(adm).toMatch(/Needs UDP\?/)
    expect(adm).toContain('Firewall off')
    expect(tab(view({ dropped: [ping], may: ADMIN }))).toContain('<h3>Firewall</h3>')
    // A private address: nothing allows ping there
    expect(acts(section(tab(view({ dropped: [{ ...ping, address: '10.1.2.3', names: undefined }, { ...ping, address: '192.168.1.1' }], may: ADMIN }))))).toEqual(['to-firewall'])
  })
  it('Allow ping asks first: what it allows, for good or 1 hour; read back as the entries POST sends', () => {
    const d = plain(E.pingDialog(['prog.hu', 'www.prog.hu']))
    expect(d).toContain('<h2>Allow ping</h2>')
    expect(d).toContain('<code>ping prog.hu</code>')
    expect(d).toContain('<code>ping www.prog.hu</code>')
    expect(d).toMatch(/value="" checked/)
    expect(d).toContain('opens no connection')
    expect(E.pingBody({ for: '1h' }, ['prog.hu', 'www.prog.hu'])).toEqual({ entries: [{ host: 'prog.hu', ping: true }, { host: 'www.prog.hu', ping: true }], for: '1h' })
    expect(E.pingBody({ for: '' }, ['1.1.1.1'])).toEqual({ entries: [{ host: '1.1.1.1', ping: true }] })
    expect(E.pingHosts('a.test,b.test')).toEqual(['a.test', 'b.test'])
    expect(E.pingHosts('')).toEqual([])
    expect(plain(E.pingDialog([HOSTILE_HOST]))).not.toContain('<d>')
  })
  it('more names: the first two and how many more', () => {
    const s = section(tab(view({ dropped: [{ ...ping, names: ['a.test', 'b.test', 'c.test', 'd.test'] }] })))
    expect(s).toContain('ping → a.test, b.test and 2 more (94.199.48.135)')
  })
  it('empty, or not read (left out of the view): no section', () => {
    expect(tab(view({ dropped: [] }))).not.toContain('Dropped by the firewall')
    expect(tab(view())).not.toContain('Dropped by the firewall')
  })
  it('names come out escaped', () => {
    const s = section(tab(view({ dropped: [{ ...ping, names: [HOSTILE_HOST] }] })))
    expect(s).toContain('a&quot;b&#39;c&lt;d&gt;.test')
    expect(s).not.toContain('<d>')
  })
  it('a poll: count and when change in place; a new line is a new shape', () => {
    const v = view({ dropped: [ping, udp] })
    expect(E.shapeOf({ ...v, dropped: [{ ...ping, count: 40, last: at(0) }, udp] })).toBe(E.shapeOf(v))
    expect(E.shapeOf({ ...v, dropped: [ping, udp, gre] })).not.toBe(E.shapeOf(v))
    expect(E.shapeOf({ ...v, dropped: [{ ...ping, names: ['other.test'] }, udp] })).not.toBe(E.shapeOf(v))
    expect(E.shapeOf(view())).not.toBe(E.shapeOf(v))
    const keys = (h: string) => [...h.matchAll(/data-egress-live="([^"]*)"/g)].map(m => m[1])
    expect(keys(E.egressTab(v, owner))).toContain('x|icmp|94.199.48.135||count')
    expect(keys(E.egressTab(v, owner))).toContain('x|udp|198.51.100.2|9999|last')
  })
})

describe('no color-only marks', () => {
  it('the list mark: an icon with its words, and none without anything waiting', () => {
    const mark = E.waitingMark({ egress: { mode: 'block', waiting: 3 } })
    expect(mark).toContain('3 waiting')
    expect(mark).toMatch(/<svg[^>]*aria-hidden="true"/)
    expect(mark).toMatch(/title="3 addresses wait for a decision on the Outgoing tab"/)
    expect(E.waitingMark({ egress: { mode: 'block', waiting: 1 } })).toContain('title="1 address waits')
    expect(E.waitingMark({ egress: { mode: 'block', waiting: 0 } })).toBe('')
    expect(E.waitingMark({})).toBe('')
  })
  it('every mark in the tab carries words: the warn and ok spans hold text', () => {
    const html = tab(view({ may: ADMIN, mode: 'monitor', private_open: true }))
    for (const m of html.matchAll(/<span class="(?:warn|ok)[^"]*"[^>]*>([\s\S]*?)<\/span>/g)) expect(m[1]).toMatch(/(?:^|>)[^<>]*[^<>\s⚠✓]/)
  })
})

describe('the notice when more addresses wait', () => {
  const lines = (...hosts: string[]) => hosts.map(h => ({ host: h, count: 1, first: at(1), last: at(1), needs: 'owner' }))
  it('once per destination, not per poll', () => {
    const k = E.noticeKeeper(30_000)
    k.offer('p9m-demo', 'demo', lines('a.test', 'b.test'))
    expect(k.take(NOW)).toEqual([{ name: 'p9m-demo', short: 'demo', hosts: ['a.test', 'b.test'] }])
    k.offer('p9m-demo', 'demo', lines('a.test', 'b.test'))
    expect(k.take(NOW + 60_000)).toBeNull()
  })
  it('at most one notice in the gap; what came meanwhile comes in the next', () => {
    const k = E.noticeKeeper(30_000)
    k.offer('p9m-demo', 'demo', lines('a.test'))
    expect(k.take(NOW)).not.toBeNull()
    k.offer('p9m-demo', 'demo', lines('c.test'))
    expect(k.take(NOW + 10_000)).toBeNull()
    expect(k.take(NOW + 30_000)).toEqual([{ name: 'p9m-demo', short: 'demo', hosts: ['c.test'] }])
  })
  it('lines seen on the tab are not noticed', () => {
    const k = E.noticeKeeper(30_000)
    k.see('p9m-demo', lines('a.test'))
    k.offer('p9m-demo', 'demo', lines('a.test'))
    expect(k.take(NOW)).toBeNull()
  })
  it('a port makes a destination of its own', () => {
    const k = E.noticeKeeper(0)
    k.offer('p9m-demo', 'demo', [{ host: 'a.test', count: 1, first: at(1), last: at(1), needs: 'owner' }])
    k.take(NOW)
    k.offer('p9m-demo', 'demo', [{ host: 'a.test', port: 8443, count: 1, first: at(1), last: at(1), needs: 'owner' }])
    expect(k.take(NOW)).toEqual([{ name: 'p9m-demo', short: 'demo', hosts: ['a.test:8443'] }])
  })
  it('its text: the sandbox and the hosts, escaped, at most three named, no reason, a way to the tab', () => {
    const html = E.noticeHtml([{ name: 'p9m-demo', short: 'demo', hosts: [HOSTILE_HOST, 'b.test', 'c.test', 'd.test', 'e.test'] }])
    expect(html).not.toContain(HOSTILE_HOST)
    expect(html).toContain('a&quot;b&#39;c&lt;d&gt;.test')
    expect(html).toContain('and 2 more')
    expect(html).not.toContain('d.test')
    expect(html).toMatch(/<button[^>]*data-egress-open="p9m-demo"[^>]*>Open its Outgoing tab<\/button>/)
    expect(html).toMatch(/data-egress-notice-close/)
  })
  it('a sandbox name that is not one opens nothing', () => {
    const html = E.noticeHtml([{ name: 'p9m-demo" onclick="x', short: 'demo', hosts: ['a.test'] }])
    expect(html).not.toContain('data-egress-open')
    expect(html).not.toContain('onclick')
  })
  it('which sandboxes grew: only their own, only up', () => {
    const before = new Map([['p9m-a', 1], ['p9m-b', 2]])
    const list = [
      { name: 'p9m-a', owner: 'me', egress: { mode: 'block', waiting: 2 } },
      { name: 'p9m-b', owner: 'me', egress: { mode: 'block', waiting: 1 } },
      { name: 'p9m-c', owner: 'other', egress: { mode: 'block', waiting: 5 } },
      { name: 'p9m-d', owner: 'me', egress: { mode: 'block', waiting: 4 } },
      { name: 'p9m-e', owner: 'me' },
    ]
    expect(E.grown(before, list, 'me')).toEqual(['p9m-a', 'p9m-d'])
    // The first poll is the baseline: nothing has grown yet
    expect(E.grown(null, list, 'me')).toEqual([])
    expect(E.counts(list)).toEqual(new Map([['p9m-a', 2], ['p9m-b', 1], ['p9m-c', 5], ['p9m-d', 4], ['p9m-e', 0]]))
  })
})

describe("the admin's page", () => {
  const settings = { base: ['registry.npmjs.org', 'github.com:22'], never: ['evil.test'], fixed_never: ['169.254.0.0/16', '10.214.0.0/16'], new_mode: 'block', owners_may_monitor: true }
  const waiting = { waiting: [{ sandbox: 'p9m-shop', owner: 'ann@x.test', ...db, asked: { reason: HOSTILE_REASON, by: 'inside', at: at(1) } }, { sandbox: 'p9m-web', owner: 'bo@x.test', ...npm, host: HOSTILE_HOST, needs: 'admin' }], more: false }
  const page = (s: Record<string, unknown> = settings, w: Record<string, unknown> = waiting) => plain(E.settingsForm(s, w, owner))
  it('what waits for an admin, from every sandbox, with the sandbox\'s name and Allow', () => {
    const html = page()
    expect(html).toContain('Waiting for an admin (2)')
    expect(lineOf(html, '10.2.0.15')).toContain('shop')
    expect(lineOf(html, '10.2.0.15')).toContain('10.2.0.15:5432')
    expect(lineOf(html, '10.2.0.15')).toContain('data-sandbox="p9m-shop"')
    expect(acts(lineOf(html, '10.2.0.15'))).toEqual(['allow', 'hour', 'refuse'])
    expect(html).not.toContain('needs an admin')
  })
  it('cut at 1000: a note says so', () => {
    expect(page()).not.toContain('Only the newest 1000')
    expect(page(settings, { ...waiting, more: true })).toContain('Only the newest 1000 are shown')
  })
  it('nothing waiting: plain words', () => {
    expect(page(settings, { waiting: [], more: false })).toContain('Nothing waits for an admin')
  })
  it('a hostile reason and host come out escaped', () => {
    const html = page()
    expect(html).not.toContain('<img')
    expect(html).not.toContain(HOSTILE_HOST)
    expect(html).toContain('a&quot;b&#39;c&lt;d&gt;.test')
  })
  it('a sandbox name that is not one gets no buttons', () => {
    const html = page(settings, { waiting: [{ sandbox: 'p9m-x"><b>', owner: 'a', ...db }], more: false })
    expect(html).not.toContain('<b>')
    expect(acts(html)).toEqual([])
  })
  it('the lists, the fixed never ranges apart, the mode for new sandboxes and whether owners may monitor', () => {
    const html = page()
    expect(html).toMatch(/<textarea[^>]*name="base"[^>]*>registry\.npmjs\.org\ngithub\.com:22<\/textarea>/)
    expect(html).toMatch(/<textarea[^>]*name="never"[^>]*>evil\.test<\/textarea>/)
    expect(html).toContain('169.254.0.0/16')
    expect(html).not.toMatch(/name="never"[^>]*>[^<]*169\.254/)
    expect(html).toMatch(/<option value="block" selected>/)
    expect(html).toMatch(/<input type="checkbox" name="owners_may_monitor" checked>/)
  })
  it('the form reads back as PUT sends it', () => {
    expect(E.settingsBody({ base: 'a.test\n\n b.test:22 \r\n', never: '', new_mode: 'monitor', owners_may_monitor: null }))
      .toEqual({ base: ['a.test', 'b.test:22'], never: [], new_mode: 'monitor', owners_may_monitor: false })
  })
  it('the damaged file: its problem on top, escaped', () => {
    const html = page({ ...settings, problem: 'damaged <x>' })
    expect(html).toMatch(/<p class="error"[^>]*role="alert"[^>]*>⚠ damaged &lt;x&gt;<\/p>/)
  })
  it('the firewall off for the run: a warning on top that nothing below is in force, and why', () => {
    const html = page({ ...settings, firewall: { status: 'off', why: 'Purgatorium is not on the egress-net network <x>.' } })
    expect(html.indexOf('role="alert"')).toBeLessThan(html.indexOf('Waiting for an admin'))
    expect(html).toMatch(/<p class="error" role="alert">⚠ Outgoing traffic is not filtered on this server: nothing below is in force, nothing is caught or counted\. Purgatorium is not on the egress-net network &lt;x&gt;\.<\/p>/)
  })
  it('pending: its reason as a warning', () => {
    const html = page({ ...settings, firewall: { status: 'pending', why: 'still starting: try again in a minute' } })
    expect(html).toMatch(/<p class="warn" role="alert">⚠ still starting: try again in a minute<\/p>/)
    expect(html).not.toContain('not filtered on this server')
  })
  it('active (or an older server without the field): nothing new', () => {
    for (const s of [{ ...settings, firewall: { status: 'active' } }, settings]) {
      const html = page(s)
      expect(html).toContain('<div data-egress-firewall></div>')
      expect(html).not.toContain('not filtered on this server')
    }
  })
  it('gateways that could not be told are named', () => {
    expect(E.savedNote([])).toBe('Saved.')
    expect(E.savedNote([{ sandbox: 'p9m-a', error: 'down' }])).toBe('Saved. These gateways could not be told yet: p9m-a (down)')
  })
})

describe('the panel', () => {
  const s = { name: 'p9m-shop', owner: 'admin', status: 'running', runtime: 'sysbox', template: 'starter', created_at: '', tunnel_urls: [] }
  const ctx = { isAdmin: true, me: 'admin', shortName: (n: string) => n, tab: 'egress', protocol: 'https:' }
  it('has an Outgoing tab, in Simple too, filled when shown', () => {
    expect(P.TABS).toContainEqual(['egress', 'Outgoing'])
    expect(P.tabsOf({ simple: true }).map(([id]: string[]) => id)).toEqual(['apps', 'egress', 'keys', 'settings'])
    expect(P.renderPanel(s, ctx)).toMatch(/data-tabpanel="egress"[^>]*><div data-egress><p class="muted">Loading…<\/p><\/div>/)
  })
})

describe('Make these the allow list: saving', () => {
  /** A server as POST entries is: a whole batch refused at its first bad entry, named as the server writes it */
  function server(bad: (h: string) => boolean, opts: { rename?: (h: string) => string; failAt?: number } = {}) {
    const kept: string[] = [], calls: number[] = []
    const save = async (batch: Array<{ host: string; port?: number }>) => {
      calls.push(batch.length)
      if (opts.failAt !== undefined && calls.length === opts.failAt) throw Object.assign(new Error('The outgoing traffic settings are damaged'), { status: 503, body: {} })
      const b = batch.find(x => bad(x.host))
      if (b) throw Object.assign(new Error('An admin must allow this'), { status: 403, body: { host: opts.rename ? opts.rename(b.host) : b.host, port: b.port } })
      kept.push(...batch.map(x => x.host))
    }
    return { save, kept, calls }
  }
  const sixty = Array.from({ length: 60 }, (_, i) => ({ host: `h${i}.example`, port: 443 }))
  it('25 refused among 60: the other 35 are saved, the 25 named with why, the mode not switched, the calls bounded', async () => {
    const bad = new Set(sixty.filter((_, i) => i % 12 < 5).map(x => x.host))
    expect(bad.size).toBe(25)
    const s = server(h => bad.has(h))
    const r = await E.saveList(sixty, s.save)
    expect(r.saved.map((x: { host: string }) => x.host).sort()).toEqual(sixty.map(x => x.host).filter(h => !bad.has(h)).sort())
    expect(r.failed.map((f: { entry: { host: string } }) => f.entry.host).sort()).toEqual([...bad].sort())
    expect(r.failed[0].reason).toBe('An admin must allow this')
    expect(E.listSaved(r)).toBe(false)
    expect(s.calls.length).toBeLessThan(80)
    expect(E.listNote(r)).toMatch(/^Still in monitor mode: not all could be allowed\. Refused: h0\.example:443 \(An admin must allow this\)/)
  })
  it('a host the server names otherwise (normalised): one at a time, nothing lost', async () => {
    const entries = [{ host: 'Ok.Example.', port: 443 }, { host: 'bücher.example', port: 443 }, { host: 'fine.example', port: 443 }]
    const s = server(h => h.startsWith('bü'), { rename: () => 'xn--bcher-kva.example' })
    const r = await E.saveList(entries, s.save)
    expect(r.saved).toEqual([entries[0], entries[2]])
    expect(r.failed).toEqual([{ entry: entries[1], reason: 'An admin must allow this' }])
    // Case and a trailing dot are the same host: it is matched and taken out at once
    const t = server(h => h === 'Bad.Example.', { rename: () => 'bad.example' })
    const r2 = await E.saveList([{ host: 'Bad.Example.', port: 443 }, { host: 'ok.example', port: 443 }], t.save)
    expect(r2.failed.map((f: { entry: { host: string } }) => f.entry.host)).toEqual(['Bad.Example.'])
    expect(t.calls).toEqual([2, 1])
  })
  it('a 503 midway stops it: error said, the mode not switched', async () => {
    const s = server(h => h === 'h3.example', { failAt: 2 })
    const r = await E.saveList(sixty, s.save)
    expect(r.error).toBe('The outgoing traffic settings are damaged')
    expect(E.listSaved(r)).toBe(false)
    expect(E.listNote(r)).toMatch(/^Still in monitor mode: saving stopped \(The outgoing traffic settings are damaged\)/)
  })
  it('all saved, in batches of 200: then the mode may switch', async () => {
    const many = Array.from({ length: 450 }, (_, i) => ({ host: `n${i}.example`, port: 443 }))
    const s = server(() => false)
    const r = await E.saveList(many, s.save)
    expect(s.calls).toEqual([200, 200, 50])
    expect(E.listSaved(r)).toBe(true)
  })
})

describe('a poll keeps the tab as it is', () => {
  it('numbers changing is not a new shape; a line, an entry, the mode, a reason are', () => {
    const v = view()
    const busier = { ...v, waiting: v.waiting.map(w => ({ ...w, count: w.count + 5, last: at(0) })), destinations: v.destinations.map(d => ({ ...d, connections: d.connections + 1, received: d.received + 9e6 })) }
    expect(E.shapeOf(busier)).toBe(E.shapeOf(v))
    expect(E.shapeOf({ ...v, waiting: [...v.waiting, folded] })).not.toBe(E.shapeOf(v))
    expect(E.shapeOf({ ...v, entries: [] })).not.toBe(E.shapeOf(v))
    expect(E.shapeOf({ ...v, mode: 'monitor' })).not.toBe(E.shapeOf(v))
    expect(E.shapeOf({ ...v, waiting: [{ ...npm, asked: { ...npm.asked, reason: 'other' } }, db] })).not.toBe(E.shapeOf(v))
  })
  it('the numbers a poll changes are keyed cells, the same in both drawings', () => {
    const keys = (h: string) => [...h.matchAll(/data-egress-live="([^"]*)"/g)].map(m => m[1])
    const a = E.egressTab(view(), owner), b = E.egressTab({ ...view(), waiting: view().waiting.map(w => ({ ...w, count: 99 })) }, owner)
    expect(keys(a)).toEqual(keys(b))
    expect(keys(a)).toContain('w|registry.example.org||count')
    expect(keys(a)).toContain('d|github.com|443|connections')
    expect(b).toMatch(/data-egress-live="w\|registry\.example\.org\|\|count">99×</)
  })
  it('a control has the same key in every drawing, and its own', () => {
    const datasets = (h: string) => [...h.matchAll(/<(?:button|input)[^>]*data-egress-act[^>]*>/g)].map(m => ({
      egressAct: /data-egress-act="([^"]*)"/.exec(m[0])![1], host: /data-host="([^"]*)"/.exec(m[0])?.[1], port: /data-port="([^"]*)"/.exec(m[0])?.[1], mode: /data-mode="([^"]*)"/.exec(m[0])?.[1] }))
    const ks = datasets(E.egressTab(view(), owner)).map(E.controlKey)
    expect(new Set(ks).size).toBe(ks.length)
    expect(datasets(E.egressTab({ ...view(), waiting: view().waiting.map(w => ({ ...w, count: 7 })) }, owner)).map(E.controlKey)).toEqual(ks)
    expect(E.controlKey({ egressAct: 'allow', host: 'a.test' })).not.toBe(E.controlKey({ egressAct: 'allow', host: 'a.test', port: '8443' }))
  })
  it('the base list keeps its open state over a redraw (a key), and a message has a Dismiss', () => {
    expect(E.egressTab(view(), owner)).toContain('<details class="egress-base" data-egress-keep="base">')
    expect(E.egressTab(view(), { ...owner, error: 'x' })).toMatch(/data-egress-act="dismiss"/)
    expect(E.egressTab(view(), owner)).not.toMatch(/data-egress-act="dismiss"/)
  })
  it('a host breaks only after its dots and hyphens', () => {
    const html = E.egressTab(view({ waiting: [{ ...npm, host: 'a-very-long-name.example.org' }] }), owner)
    expect(html).toContain('<code>a-<wbr>very-<wbr>long-<wbr>name.<wbr>example.<wbr>org</code>')
  })
})

describe('the notice: what it remembers, and each poll', () => {
  const lines = (...hosts: string[]) => hosts.map(h => ({ host: h, count: 1, first: at(1), last: at(1), needs: 'owner' }))
  it('remembers only the lines still on the lists', () => {
    const k = E.noticeKeeper(0)
    k.offer('p9m-a', 'a', lines(...Array.from({ length: 200 }, (_, i) => `x${i}.test`)))
    k.offer('p9m-a', 'a', lines('y.test'))
    expect(k.size()).toBe(1)
    for (let i = 0; i < 600; i++) k.see(`p9m-s${i}`, lines('z.test'))
    expect(k.size()).toBeLessThanOrEqual(501)
  })
  it('the first poll is the baseline; at most five sandboxes asked a poll, the rest at the next', () => {
    const list = Array.from({ length: 7 }, (_, i) => ({ name: `p9m-${i}`, owner: 'me', egress: { mode: 'block', waiting: 3 } }))
    const first = E.noticePlan(null, list, 'me')
    expect(first.fetch).toEqual([])
    const grownList = list.map(s => ({ ...s, egress: { mode: 'block', waiting: 4 } }))
    const second = E.noticePlan(first.counts, grownList, 'me')
    expect(second.fetch).toEqual(['p9m-0', 'p9m-1', 'p9m-2', 'p9m-3', 'p9m-4'])
    expect(E.noticePlan(second.counts, grownList, 'me').fetch).toEqual(['p9m-5', 'p9m-6'])
  })
})

describe('style', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', '..', 'ui', 'style.css'), 'utf8')
  it("the admin's waiting mark shows in Simple too, though the settings item is Advanced", () => {
    expect(css).toMatch(/body\[data-mode="simple"\] \.rail \.rail-item\.adv\.has-mark \{[^}]*display: flex !important/)
  })
  it('a host breaks at its break points, not anywhere', () => {
    expect(css).not.toMatch(/\.egress-host code \{[^}]*overflow-wrap: anywhere/)
  })
})
