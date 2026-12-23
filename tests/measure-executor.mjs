// tests/measure-executor.sh: fill | round (VERSION=old|new) | table | pool (a run's log on stdin)
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
const { API, P9M_TOKEN, OUT, VERSION, SHARD } = process.env, N = Number(process.env.N)
const sleep = ms => new Promise(r => setTimeout(r, ms)), now = () => performance.now()
async function api(method, p, body) {
  const r = await fetch(API + p, { method, headers: { Authorization: `Bearer ${P9M_TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(300_000) })
  const t = await r.text()
  if (!r.ok) throw new Error(`${method} ${p}: ${r.status} ${t.slice(0, 300)}`)
  return t
}
const timed = async f => { const t = now(); await f(); return now() - t }
const make = name => api('POST', '/sandboxes', { name, create_inner_stack: false, idle_timeout: '4h' })
const inside = (n, script) => execFileSync('docker', ['exec', `p9m-${n}`, 'sh', '-c', script], { stdio: 'ignore', timeout: 60_000 })
// Its own Docker up: stopped before that, a sandbox takes longer for reasons of its own
const ready = async n => {
  for (let i = 0; i < 180; i++) { try { execFileSync('docker', ['exec', `p9m-${n}`, 'docker', 'info'], { stdio: 'ignore', timeout: 10_000 }); await sleep(4000); return } catch { await sleep(500) } }
  throw new Error(`${n}: not ready`)
}
const SAVED = 'ms001', BACKUPS = `/sandboxes/p9m-${SAVED}/backups`
const backups = async () => JSON.parse(await api('GET', BACKUPS))
// what: last (a backup) or last_restore. Asked every 250 ms, on both versions
async function ended(what, before) {
  for (const until = now() + 600_000; now() < until; await sleep(250)) {
    const b = await backups()
    if ((b[what]?.at ?? '') === before || b.doing || b.being_made.length) continue
    if (b[what].result !== 'ok') throw new Error(`${what}: ${JSON.stringify(b[what])}`)
    return b
  }
  throw new Error(`${what}: not ended in 10 minutes`)
}
const newest = b => b.backups.find(x => !x.safety_until)
async function backUp() { const before = (await backups()).last?.at ?? ''; await api('POST', BACKUPS); return ended('last', before) }
async function restore() {
  const b = await backups()
  await api('POST', `${BACKUPS}/${newest(b).id}/restore`, { in_place: true, confirm: SAVED })
  return ended('last_restore', b.last_restore?.at ?? '')
}
const awake = async () => { if (JSON.parse(await api('GET', `/sandboxes/p9m-${SAVED}`)).status !== 'running') await api('POST', `/sandboxes/p9m-${SAVED}/start`); await ready(SAVED) }
const newData = () => inside(SAVED, 'head -c 100000000 /dev/urandom > /root/data')

const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))] }
const median = a => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }
/** rounds: [version, figures][]; a figure's samples of one version together */
function table(rounds) {
  const all = { old: {}, new: {} }
  for (const [v, r] of rounds) for (const [k, a] of Object.entries(r)) (all[v][k] ??= []).push(...a)
  const cell = a => a?.length ? `${median(a).toFixed(0)} / ${q(a, .95).toFixed(0)} (${a.length})` : '-'
  const lines = ['| ms, median / p95 (n) | old: v0.25.0 | new, with the login service | difference of the medians |', '|---|---|---|---|']
  for (const k of Object.keys({ ...all.old, ...all.new })) {
    const a = all.old[k], b = all.new[k], d = a?.length && b?.length ? median(b) - median(a) : null
    lines.push(`| ${k} | ${cell(a)} | ${cell(b)} | ${d === null ? '-' : `${d > 0 ? '+' : ''}${d.toFixed(0)} ms, ${d > 0 ? '+' : ''}${(100 * d / median(a)).toFixed(0)} %`} |`)
  }
  return lines.join('\n')
}

const step = process.argv[2]
if (step === 'fill') {
  const names = Array.from({ length: N }, (_, i) => `ms${String(i).padStart(3, '0')}`)
  await Promise.all([0, 1, 2, 3].map(async () => { for (let n; (n = names.shift());) { await make(n); await ready(n); if (n > 'ms003') await api('POST', `/sandboxes/p9m-${n}/stop`) } }))
  // The first backup makes the repository and starts its upkeep: not among the figures
  await api('PUT', BACKUPS, { enabled: true, cron: '0 3 * * *', time_zone: 'UTC' })
  newData(); await backUp(); await awake()
} else if (step === 'round') {
  const r = {}, one = `/sandboxes/p9m-${SAVED}`, start = now()
  // n samples, or as many as fit until that minute of the round, at least one: the whole run stays under 40 minutes
  const samples = async (n, minute, f) => { for (let i = 0; i < n && (i === 0 || now() - start < minute * 60_000); i++) await f(i) }
  const add = (k, ms) => (r[k] ??= []).push(ms)
  for (const p of ['/sandboxes', one]) await api('GET', p)
  // A list kept for 2 s: asked again at once, and after it ran out
  await samples(80, 1, async () => add('list, asked again at once', await timed(() => api('GET', '/sandboxes'))))
  await samples(12, 2, async () => { await sleep(2600); add('list, afresh', await timed(() => api('GET', '/sandboxes'))) })
  await samples(12, 3, async () => { await sleep(2600); add('details, afresh', await timed(() => api('GET', one))) })
  await samples(6, 6, async i => {
    const n = `mx${VERSION}${i}`, p = `/sandboxes/p9m-${n}`
    add('create', await timed(() => make(n))); await ready(n)
    add('stop', await timed(() => api('POST', `${p}/stop`)))
    add('start', await timed(() => api('POST', `${p}/start`))); await ready(n)
    add('delete', await timed(() => api('DELETE', p)))
  })
  await awake()
  await samples(4, 8.5, async () => {
    newData()
    let b; add('backup, 100 MB new', await timed(async () => { b = await backUp() }))
    const stopped = newest(b).stopped_ms
    if (stopped !== null) add('backup: the sandbox stopped', stopped)
    await awake()
  })
  // With the safety backup a restore in place makes first
  await samples(3, 10.5, async () => { newData(); add('restore in place', await timed(restore)); await awake() })
  fs.writeFileSync(`${OUT}/r-${VERSION}.json`, JSON.stringify(r))
  console.log('RAW', SHARD, VERSION, JSON.stringify(r, (k, v) => typeof v === 'number' ? Math.round(v) : v))
} else if (step === 'table') {
  console.log(`\n### Runner ${SHARD}, ${SHARD % 2 ? 'old first' : 'new first'}\n\n${table(['old', 'new'].map(v => [v, JSON.parse(fs.readFileSync(`${OUT}/r-${v}.json`, 'utf8'))]))}\n`)
} else if (step === 'pool') {
  const rounds = [...fs.readFileSync(0, 'utf8').matchAll(/RAW (\d+) (old|new) (\{.*\})/g)].map(m => [m[2], JSON.parse(m[3])])
  console.log(`${rounds.length} rounds\n\n${table(rounds)}`)
} else throw new Error('fill, round, table or pool')
