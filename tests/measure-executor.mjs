import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
const { API, P9M_TOKEN, P9M_PASSWORD, OUT, LABEL } = process.env, N = Number(process.env.N)
const sleep = ms => new Promise(r => setTimeout(r, ms)), now = () => performance.now()
const sh = (...a) => execFileSync(a[0], a.slice(1), { encoding: 'utf8' }).trim()
async function api(method, p, body) {
  const r = await fetch(API + p, { method, headers: { Authorization: `Bearer ${P9M_TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(300_000) })
  const t = await r.text()
  if (!r.ok) throw new Error(`${method} ${p}: ${r.status} ${t.slice(0, 300)}`)
  return t
}
const timed = async f => { const t = now(); await f(); return now() - t }
const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))] }
const make = name => api('POST', '/sandboxes', { name, create_inner_stack: false, idle_timeout: '4h' })
// Stopped before its init listens, a sandbox takes the whole 3 minutes of its grace period: its own Docker up first
const ready = async n => {
  for (let i = 0; i < 120; i++) { try { execFileSync('docker', ['exec', `p9m-${n}`, 'docker', 'info'], { stdio: 'ignore', timeout: 10_000 }); await sleep(4000); return } catch { await sleep(500) } }
  throw new Error(`${n}: not ready`)
}
const step = process.argv[2]
if (step === 'fill') {
  const names = Array.from({ length: N }, (_, i) => `ms${String(i).padStart(3, '0')}`)
  await Promise.all([0, 1, 2, 3].map(async () => { for (let n; (n = names.shift());) { await make(n); await ready(n); if (n > 'ms003') await api('POST', `/sandboxes/p9m-${n}/stop`) } }))
  sh('docker', 'exec', 'p9m-ms000', 'sh', '-c', 'head -c 1000000000 /dev/zero > /root/big')
} else if (step === 'round') {
  const r = {}, one = '/sandboxes/p9m-ms001'
  for (const p of ['/me', '/sandboxes', one]) await api('GET', p)
  const add = async (k, n, p, gap) => { r[k] = []; for (let i = 0; i < n; i++) { if (gap) await sleep(gap); r[k].push(await timed(() => api('GET', p))) } }
  // A list kept for 2 s: asked again at once, and after it ran out
  await add('list, shared', 80, '/sandboxes'); await add('details, shared', 80, one); await add('/me, shared', 80, '/me')
  await add('list, afresh', 15, '/sandboxes', 2600); await add('details, afresh', 15, one, 2600)
  r['list, 10 clients'] = []; const until = now() + 10_000
  await Promise.all(Array.from({ length: 10 }, async () => { while (now() < until) r['list, 10 clients'].push(await timed(() => api('GET', '/sandboxes'))) }))
  r.create = []; r.stop = []; r.start = []; r.delete = []
  for (let i = 0; i < 5; i++) {
    const n = `mx${LABEL.replace(/\W/g, '')}${i}`, p = `/sandboxes/p9m-${n}`
    r.create.push(await timed(() => make(n))); await ready(n); r.stop.push(await timed(() => api('POST', `${p}/stop`)))
    r.start.push(await timed(() => api('POST', `${p}/start`))); await ready(n); r.delete.push(await timed(() => api('DELETE', p)))
  }
  r['download 1 GB'] = []
  for (let i = 0; i < 3; i++) r['download 1 GB'].push(await timed(async () => {
    const x = await fetch(`${API}/sandboxes/p9m-ms000/files/content?path=/root/big`, { headers: { Authorization: `Bearer ${P9M_TOKEN}` } })
    let n = 0; for await (const c of x.body) n += c.length
    if (n !== 1e9) throw new Error(`download: ${x.status}, ${n} bytes`)
  }))
  const login = await fetch(`${API}/login`, { method: 'POST', redirect: 'manual', headers: { Origin: API }, body: new URLSearchParams({ username: 'admin', password: P9M_PASSWORD }) })
  const cookie = login.headers.getSetCookie().map(c => c.split(';')[0]).find(c => c.startsWith('p9m_session='))
  if (!cookie) throw new Error(`login: ${login.status}`)
  const { WebSocket } = await import('ws')
  const ws = new WebSocket(`${API.replace('http', 'ws')}${one}/terminal`, { headers: { Cookie: cookie, Origin: API } })
  let got = () => {}; const seen = []
  ws.on('message', d => { const m = JSON.parse(d); seen.push(m); if (m.type === 'output') got(m.data) })
  await new Promise((ok, no) => { ws.on('error', no); ws.on('close', () => no(new Error('terminal closed: ' + JSON.stringify(seen).slice(0, 400)))); const t = setInterval(() => { if (seen.some(m => m.type === 'output')) { clearInterval(t); ok() } }, 50); setTimeout(() => no(new Error('no terminal')), 30_000).unref() })
  await sleep(1500); r['terminal echo'] = []
  for (let i = 0; i < 300; i++) {
    if (i % 30 === 29) { ws.send(JSON.stringify({ type: 'input', data: '\x15' })); await sleep(200) }
    r['terminal echo'].push(await timed(() => new Promise((ok, no) => { const t = setTimeout(() => no(new Error('no echo')), 10_000); got = d => { if (d.includes('x')) { clearTimeout(t); ok() } }; ws.send(JSON.stringify({ type: 'input', data: 'x' })) })))
    await sleep(8)
  }
  ws.removeAllListeners('close'); ws.close()
  // At rest, nobody asking: CPU of 40 s, then memory
  await sleep(8000)
  const parts = ['p9m', 'p9m-executor', 'docker-filter'].map(s => [s, sh('docker', 'ps', '-q', '--no-trunc', '--filter', `label=com.docker.compose.service=${s}`, '--filter', 'label=com.docker.compose.project=p9m')]).filter(x => x[1])
  const cpu = id => Number(/usage_usec (\d+)/.exec(fs.readFileSync(`/sys/fs/cgroup/system.slice/docker-${id}.scope/cpu.stat`, 'utf8'))[1])
  const mem = id => { const d = `/sys/fs/cgroup/system.slice/docker-${id}.scope`; return (Number(fs.readFileSync(`${d}/memory.current`, 'utf8')) - Number(/^file (\d+)/m.exec(fs.readFileSync(`${d}/memory.stat`, 'utf8'))[1])) / 1e6 }
  const a = parts.map(([, id]) => cpu(id)), t = now(); await sleep(40_000); const s = (now() - t) / 1000
  r.rest = Object.fromEntries(parts.map(([k, id], i) => [k, { cpu: (cpu(id) - a[i]) / 1e4 / s, mb: mem(id) }]))
  fs.writeFileSync(`${OUT}/r-${LABEL}.json`, JSON.stringify(r)); console.log('RAW', LABEL, JSON.stringify(r, (k, v) => typeof v === 'number' ? Math.round(v * 100) / 100 : v))
} else {
  const rs = fs.readdirSync(OUT).filter(f => /^r-/.test(f)).sort().map(f => [f.slice(2, -5), JSON.parse(fs.readFileSync(`${OUT}/${f}`, 'utf8'))])
  console.log(`\n| ms, p50 / p95 (n) | ${rs.map(r => r[0]).join(' | ')} |\n|---|${rs.map(() => '---').join('|')}|`)
  for (const k of Object.keys(rs[0][1]).filter(k => k !== 'rest')) console.log(`| ${k} | ${rs.map(([, r]) => `${q(r[k], .5).toFixed(1)} / ${q(r[k], .95).toFixed(1)} (${r[k].length})`).join(' | ')} |`)
  for (const s of ['p9m', 'p9m-executor', 'docker-filter']) console.log(`| at rest: ${s} | ${rs.map(([, r]) => r.rest[s] ? `${r.rest[s].cpu.toFixed(1)} % of a CPU, ${r.rest[s].mb.toFixed(0)} MB` : '-').join(' | ')} |`)
}
