// The checks of tests/audit.sh that read JSON, CSV and the log's files: plain Node, no packages. Each prints what it
// found and exits 0, or prints why not and exits 1. Never prints a token or a request's body: the secrets it looks for
// come in the environment, and only where they were found is said.
//   node check.mjs <command> [args]   (the commands are below, each with its own comment)
import fs from 'node:fs'
import path from 'node:path'

const MONTH_FILE = /^\d{4}-\d{2}\.jsonl$/
const [cmd, ...args] = process.argv.slice(2)
const env = name => process.env[name] ?? ''
const fail = msg => { console.log(msg); process.exit(1) }
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) { fail(`not JSON: ${e.message}`) } }
/** The month files' lines, oldest file first, each line without its newline. */
function logLines(dir) {
  const out = []
  for (const name of fs.readdirSync(dir).filter(n => MONTH_FILE.test(n)).sort()) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8')
    if (text && !text.endsWith('\n')) fail(`${name} does not end with a newline`)
    for (const line of text.split('\n').slice(0, -1)) out.push({ file: name, line })
  }
  return out
}
/** An event in a message: its seq and action only (no detail, no target: nothing of anyone's) */
const brief = e => `#${e.seq} ${e.action} ${e.outcome}`

const commands = {
  // get <file> <key>: a top-level string, number or boolean of a JSON answer (empty when there is none)
  get([file, key]) {
    const v = readJson(file)?.[key]
    console.log(['string', 'number', 'boolean'].includes(typeof v) ? String(v) : '')
  },

  // error <file>: the error field of a JSON answer, cut (for a failure message; the answers it is used on hold no secret)
  error([file]) {
    let text = ''
    try { text = fs.readFileSync(file, 'utf8') } catch { /* none */ }
    let v
    try { v = JSON.parse(text)?.error } catch { /* not JSON */ }
    console.log(String(v ?? '').slice(0, 300))
  },

  // mcp-name <file>: the sandbox name in a create_sandbox tool call's answer (JSON, or an event stream's data lines).
  // The tool's text holds the sandbox's keys: only its name is printed, or the tool's error
  'mcp-name'([file]) {
    const text = fs.readFileSync(file, 'utf8')
    const messages = text.trimStart().startsWith('{') ? [text]
      : text.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim())
    let msg = null
    for (const m of messages) { try { const j = JSON.parse(m); if (j.id === 1) msg = j } catch { /* not JSON */ } }
    if (!msg) fail('no JSON-RPC answer with id 1')
    if (msg.error) fail(`JSON-RPC error: ${String(msg.error.message ?? '').slice(0, 300)}`)
    const said = (msg.result?.content ?? []).map(c => c.text ?? '').join('')
    if (msg.result?.isError) fail(`the tool failed: ${said.slice(0, 300)}`)
    let name
    try { name = JSON.parse(said).name } catch { fail('the tool answered something that is not JSON') }
    if (typeof name !== 'string' || !name) fail('the tool answered no name')
    console.log(name)
  },

  // newest <file>: "<seq> <at>" of the newest event of a GET /audit answer
  newest([file]) {
    const e = readJson(file).events?.[0]
    if (!e) fail('no event')
    console.log(`${e.seq} ${e.at}`)
  },

  // has-action <file> <action>: whether a GET /audit answer holds an event of this action
  'has-action'([file, action]) {
    if (!(readJson(file).events ?? []).some(e => e.action === action)) fail(`no ${action}`)
  },

  // order <file>: GET /audit holds the acts of step 1 in this order. Env: TOKEN_NAME, TOKEN_ID, SANDBOX, FILE_PATH,
  // FILE_SIZE, WAKE_HOST
  order([file]) {
    const body = readJson(file)
    if (body.next_before !== null) fail('more than one page of events since the start: raise the limit')
    const events = [...body.events].reverse()
    const sbx = env('SANDBOX'), tid = env('TOKEN_ID'), fpath = env('FILE_PATH'), fsize = Number(env('FILE_SIZE'))
    const on = e => e.target?.kind === 'sandbox' && e.target?.name === sbx
    const byToken = e => e.actor?.sub === 'admin' && e.actor?.via === 'token' && e.actor?.token_id === tid
    const ok = e => e.outcome === 'ok'
    const steps = [
      ['token.create by the admin token, the new token as its target', e => e.action === 'token.create' && ok(e) && e.actor?.sub === 'admin'
        && e.actor?.via === 'admin-token' && e.detail?.name === env('TOKEN_NAME') && e.target?.kind === 'token' && e.target?.name === tid],
      ['sandbox.create over MCP by the token, with an address', e => e.action === 'sandbox.create' && ok(e) && e.status === 201
        && e.channel === 'mcp' && byToken(e) && on(e) && e.target?.owner === 'admin' && typeof e.ip === 'string' && e.ip.length > 0],
      ['sandbox.files.write of the file', e => e.action === 'sandbox.files.write' && ok(e) && e.channel === 'api' && byToken(e) && on(e)
        && e.detail?.path === fpath && e.detail?.size === fsize],
      ['sandbox.files.download of the file', e => e.action === 'sandbox.files.download' && ok(e) && byToken(e) && on(e) && e.detail?.path === fpath],
      ['sandbox.stop', e => e.action === 'sandbox.stop' && ok(e) && byToken(e) && on(e)],
      ['sandbox.wake by the web request', e => e.action === 'sandbox.wake' && on(e) && e.detail?.by === 'web' && e.detail?.address === env('WAKE_HOST')],
      ['login.admin denied (the wrong password)', e => e.action === 'login.admin' && e.outcome === 'denied' && e.actor?.sub === 'admin'
        && typeof e.ip === 'string' && e.ip.length > 0],
      ['sandbox.delete, with the owner', e => e.action === 'sandbox.delete' && ok(e) && byToken(e) && on(e) && e.target?.owner === 'admin'],
      ['token.revoke of the token', e => e.action === 'token.revoke' && ok(e) && e.actor?.via === 'admin-token'
        && e.target?.kind === 'token' && e.target?.name === tid],
    ]
    let i = 0
    const found = []
    for (const [what, test] of steps) {
      while (i < events.length && !test(events[i])) i++
      if (i === events.length) {
        const after = found.length ? found[found.length - 1].seq : 0
        const seen = events.filter(e => e.seq > after).slice(0, 40).map(brief).join(', ')
        fail(`no ${what} after #${after}; after it: ${seen || 'nothing'}`)
      }
      found.push(events[i++])
    }
    console.log(found.map(brief).join(', '))
  },

  // wake <file>: exactly one sandbox.wake of the sandbox in a GET /audit answer, by a web request: channel api, ok, an
  // anonymous visitor with an address, the host asked for, from asleep, the user agent sent. Env: SANDBOX, WAKE_HOST,
  // WAKE_UA
  wake([file]) {
    const wakes = (readJson(file).events ?? []).filter(e => e.action === 'sandbox.wake' && e.target?.name === env('SANDBOX'))
    if (wakes.length !== 1) fail(`${wakes.length} sandbox.wake events for it: ${wakes.map(e => `#${e.seq} by ${e.detail?.by}`).join(', ')}`)
    const e = wakes[0], d = e.detail ?? {}
    const wrong = [
      e.outcome !== 'ok' && `outcome ${e.outcome}`,
      e.channel !== 'api' && `channel ${e.channel}`,
      e.actor?.sub !== 'anonymous' && `actor ${e.actor?.sub}`,
      !(typeof e.ip === 'string' && e.ip) && 'no ip',
      e.target?.kind !== 'sandbox' && `target kind ${e.target?.kind}`,
      e.target?.owner !== 'admin' && `owner ${e.target?.owner}`,
      d.by !== 'web' && `by ${d.by}`,
      d.address !== env('WAKE_HOST') && `address ${d.address}`,
      d.from !== 'asleep' && `from ${d.from}`,
      d.user_agent !== env('WAKE_UA') && `user_agent ${JSON.stringify(d.user_agent)}`,
    ].filter(Boolean)
    if (wrong.length) fail(`#${e.seq}: ${wrong.join(', ')}`)
    console.log(`#${e.seq}, from ${e.ip}`)
  },

  // ip <file>: the audit.read whose filter holds the env's MARKER has an ip, and not the env's FORGED one
  ip([file]) {
    const e = (readJson(file).events ?? []).find(e => e.action === 'audit.read' && String(e.detail?.filter ?? '').includes(env('MARKER')))
    if (!e) fail('no audit.read with the marker')
    if (!(typeof e.ip === 'string' && e.ip)) fail(`#${e.seq} has no ip`)
    if (e.ip.includes(env('FORGED'))) fail(`#${e.seq} has the forged ip ${e.ip}`)
    console.log(e.ip)
  },

  // whole <dir>: a copy with at least one month file, each ending with its newline (not caught half-way)
  whole([dir]) {
    const names = fs.readdirSync(dir).filter(n => MONTH_FILE.test(n))
    if (!names.length) fail('no month file')
    const torn = names.filter(n => { const b = fs.readFileSync(path.join(dir, n)); return b.length && b[b.length - 1] !== 0x0a })
    if (torn.length) fail(`${torn.join(', ')} does not end with a newline`)
    console.log(`${names.length} files`)
  },

  // owner-view <file>: a sandbox's events as its owner's token sees them (GET /sandboxes/<name>/audit). Env: SANDBOX
  'owner-view'([file]) {
    const events = readJson(file).events ?? []
    const other = events.find(e => e.target?.name !== env('SANDBOX') || e.target?.owner?.toLowerCase() !== 'admin')
    if (other) fail(`an event of something else: ${brief(other)}`)
    const actions = new Set(events.map(e => e.action))
    const missing = ['sandbox.create', 'sandbox.files.write', 'sandbox.stop', 'sandbox.delete'].filter(a => !actions.has(a))
    if (missing.length) fail(`missing: ${missing.join(', ')} (it has ${events.map(brief).join(', ')})`)
    console.log(`${events.length} events`)
  },

  // export-jsonl <dir> <export file> <to>: the export up to <to> is the month files' lines with an at up to <to>
  'export-jsonl'([dir, file, to]) {
    const want = logLines(dir).filter(({ line }) => JSON.parse(line).at <= to).map(({ line }) => line)
    const got = fs.readFileSync(file, 'utf8')
    if (got !== want.map(l => l + '\n').join('')) {
      const lines = got.split('\n').filter(Boolean)
      const at = Math.max(lines.length, want.length) === lines.length ? lines.findIndex((l, n) => l !== want[n]) : want.findIndex((l, n) => l !== lines[n])
      fail(`the export differs from the file: ${lines.length} lines against ${want.length}, ${at < 0 ? 'the same lines, not the same newlines' : `first difference at line ${at + 1}`}`)
    }
    if (!want.length) fail('nothing in the range')
    console.log(`${want.length} lines`)
  },

  // export-csv <csv file> <jsonl export>: a header, then one record per line of the JSON export, the same seq in order
  'export-csv'([file, jsonl]) {
    const text = fs.readFileSync(file, 'utf8')
    const records = csvRecords(text)
    const header = 'seq,at,action,outcome,status,channel,actor,via,token_id,ip,target_kind,target,owner,detail,hash'
    if (records[0]?.join(',') !== header) fail(`not the header: ${JSON.stringify((records[0] ?? []).join(',').slice(0, 200))}`)
    const seqs = fs.readFileSync(jsonl, 'utf8').split('\n').filter(Boolean).map(l => String(JSON.parse(l).seq))
    const got = records.slice(1).map(r => r[0])
    if (got.length !== seqs.length) fail(`${got.length} records against ${seqs.length} lines`)
    const at = got.findIndex((s, n) => s !== seqs[n])
    if (at >= 0) fail(`record ${at + 1} has seq ${got[at]}, the line ${seqs[at]}`)
    console.log(`${got.length} records`)
  },

  // secrets <dir>: none of the env's SECRET_1, SECRET_2… is in any file of the folder. In an event's hash and prev, and
  // the hash an audit.head carries, a short secret could turn up by chance (they are hex): those are left out of the
  // search, nothing else
  secrets([dir]) {
    const secrets = Object.keys(process.env).filter(k => /^SECRET_\d+$/.test(k)).map(k => [k, process.env[k]]).filter(([, v]) => v)
    if (!secrets.length) fail('no secret to look for')
    const hits = []
    for (const name of fs.readdirSync(dir)) {
      const text = fs.readFileSync(path.join(dir, name), 'utf8')
      const lines = MONTH_FILE.test(name) ? text.split('\n') : [text]
      lines.forEach((line, n) => {
        let hay = line
        if (MONTH_FILE.test(name) && line) {
          try {
            const { hash: _h, prev: _p, ...rest } = JSON.parse(line)
            if (rest.action === 'audit.head' && rest.detail) delete rest.detail.hash
            hay = JSON.stringify(rest)
          } catch { /* searched as it is */ }
        }
        for (const [k, v] of secrets) if (hay.includes(v)) hits.push(`${k} in ${name}${MONTH_FILE.test(name) ? ` line ${n + 1}` : ''}`)
      })
    }
    if (hits.length) fail(hits.join(', '))
    console.log(`${secrets.length} secrets, none found`)
  },

  // tamper <dir>: one character changed in a copy of the log (the last digit of an event's time, in the middle line of
  // the newest month file); prints "<file> <line>"
  tamper([dir]) {
    const name = fs.readdirSync(dir).filter(n => MONTH_FILE.test(n)).sort().pop()
    if (!name) fail('no month file')
    const file = path.join(dir, name)
    const lines = fs.readFileSync(file, 'utf8').split('\n')
    const n = Math.floor((lines.length - 1) / 2)           // lines.length - 1 whole lines: the last element is ''
    const m = /"at":"[^"]*?(\d)Z"/.exec(lines[n])
    if (!m) fail(`no time in ${name} line ${n + 1}`)
    const pos = m.index + m[0].length - 3
    const digit = lines[n][pos]
    lines[n] = lines[n].slice(0, pos) + (digit === '9' ? '8' : String(Number(digit) + 1)) + lines[n].slice(pos + 1)
    fs.writeFileSync(file, lines.join('\n'))
    console.log(`${name} ${n + 1}`)
  },

  // frames <listener log>: every frame an RFC 5424 line of facility 13 (<110>) whose message is an event's JSON as in
  // the file; audit.head among them, and the audit.read whose filter has the env's MARKER. Prints the marker event's
  // "<seq> <hash>"
  frames([file]) {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
    const bad = lines.find(l => l.startsWith('BAD '))
    if (bad) fail(`the collector could not read the stream: ${bad.slice(4, 200)}`)
    const events = []
    for (const l of lines.filter(l => l.startsWith('FRAME '))) {
      const msg = JSON.parse(l.slice(6))
      const m = /^<110>1 (\S+) (\S+) p9m - audit - (\{.*\})$/s.exec(msg)
      if (!m) fail(`a frame that is not an RFC 5424 audit line: ${JSON.stringify(msg.slice(0, 80))}`)
      let e
      try { e = JSON.parse(m[3]) } catch { fail(`a frame whose message is not whole JSON (${msg.length} characters)`) }
      if (JSON.stringify(e) !== m[3]) fail(`#${e.seq}: its JSON is not written as the file writes it`)
      if (e.at !== m[1]) fail(`#${e.seq}: the header's time ${m[1]} is not the event's ${e.at}`)
      events.push(e)
    }
    if (!events.length) fail('no frame')
    if (!events.some(e => e.action === 'audit.head')) fail(`no audit.head among ${events.map(brief).join(', ')}`)
    const marker = events.find(e => e.action === 'audit.read' && String(e.detail?.filter ?? '').includes(env('MARKER')))
    if (!marker) fail(`no audit.read with the marker among ${events.map(brief).join(', ')}`)
    console.log(`${marker.seq} ${marker.hash}`)
  },

  // event-hash <file> <seq>: the hash of the event with this seq in a GET /audit answer
  'event-hash'([file, seq]) {
    const e = (readJson(file).events ?? []).find(e => String(e.seq) === seq)
    if (!e) fail(`no #${seq}`)
    console.log(e.hash)
  },
}

/** CSV records (every cell quoted, CRLF between records, a cell may hold a newline) */
function csvRecords(text) {
  const records = []
  let cells = [], cell = '', quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++ }
      else if (c === '"') quoted = false
      else cell += c
    } else if (c === '"') quoted = true
    else if (c === ',') { cells.push(cell); cell = '' }
    else if (c === '\r' && text[i + 1] === '\n') { cells.push(cell); records.push(cells); cells = []; cell = ''; i++ }
    else cell += c
  }
  if (cell || cells.length) { cells.push(cell); records.push(cells) }
  return records
}

if (!Object.hasOwn(commands, cmd ?? '')) fail(`usage: node check.mjs <${Object.keys(commands).join('|')}> …`)
commands[cmd](args)
