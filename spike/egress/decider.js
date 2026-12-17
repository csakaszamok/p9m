// Stands in for Purgatorium: answers Envoy's checks and the sandbox's DNS. /state/policy.json {mode, allow}
const fs = require('fs'), dgram = require('dgram'), net = require('net')
const grpc = require('/d/node_modules/@grpc/grpc-js'), loader = require('/d/node_modules/@grpc/proto-loader'), dns = require('/d/node_modules/dns-packet')
const policy = () => { try { return JSON.parse(fs.readFileSync('/state/policy.json', 'utf8')) } catch { return { mode: 'block', allow: [] } } }
const log = o => { const s = JSON.stringify({ t: new Date().toISOString(), ...o }); console.log(s); fs.appendFileSync('/state/log.jsonl', s + '\n') }
const names = new Map() // ip -> Set(name)
const ok = (allow, n) => allow.some(a => a === n || (a.startsWith('*.') && n.endsWith(a.slice(1))))
const pkg = loader.loadSync('/d/authz.proto', { keepCase: true, defaults: true })
const srv = new grpc.Server()
srv.addService(grpc.loadPackageDefinition(pkg).envoy.service.auth.v3.Authorization.service, {
  Check: (call, cb) => {
    const a = call.request.attributes || {}, d = a.destination?.address?.socket_address || {}, sni = a.tls_session?.sni || ''
    const p = policy(), known = [...(names.get(d.address) || [])]
    let verdict = p.allow.includes(`${d.address}:${d.port_value}`) ? 'allow'
      : sni ? (!ok(p.allow, sni) ? 'sni not allowed' : !known.includes(sni) ? 'sni does not match the address' : 'allow')
      : known.some(n => ok(p.allow, n)) ? 'allow' : 'name not allowed'
    const pass = p.mode === 'monitor' || verdict === 'allow'
    log({ kind: 'tcp', dst: d.address, port: d.port_value, sni, known, mode: p.mode, verdict, pass })
    cb(null, { status: { code: pass ? 0 : 7 } })
  },
})
srv.bindAsync('127.0.0.1:9000', grpc.ServerCredentials.createInsecure(), e => { if (e) throw e; log({ kind: 'up' }) })
const s = dgram.createSocket('udp4')
s.on('message', (m, r) => {
  let q; try { q = dns.decode(m) } catch { return }
  const n = (q.questions[0]?.name || '').toLowerCase(), p = policy(), pass = p.mode === 'monitor' || ok(p.allow, n)
  log({ kind: 'dns', name: n, type: q.questions[0]?.type, mode: p.mode, pass })
  if (!pass) return s.send(dns.encode({ id: q.id, type: 'response', flags: 5 | dns.RECURSION_AVAILABLE, questions: q.questions }), r.port, r.address)
  const u = dgram.createSocket('udp4'); const t = setTimeout(() => u.close(), 5000)
  u.on('message', b => {
    clearTimeout(t); u.close()
    try { for (const x of dns.decode(b).answers) if (x.type === 'A') { if (!names.has(x.data)) names.set(x.data, new Set()); names.get(x.data).add(n) } } catch {}
    s.send(b, r.port, r.address)
  })
  u.on('error', () => {}); u.send(m, 53, '127.0.0.11')
})
s.bind(53, process.env.GW_IP)
process.on('uncaughtException', e => console.log('decider error', e.message))
