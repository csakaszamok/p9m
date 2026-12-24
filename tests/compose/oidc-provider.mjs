// The test's OpenID Connect provider (oidc-provider.yml): an authorization code flow with PKCE for one client. Who signs
// in is what the test's browser adds to the authorization address: as=<e-mail>, and verified=false for an address the
// provider did not check. Nothing is asked and nothing is kept.
import crypto from 'node:crypto'
import http from 'node:http'

const { ISSUER, CLIENT_ID, CLIENT_SECRET, PORT = '8080' } = process.env
if (!ISSUER || !CLIENT_ID || !CLIENT_SECRET) throw new Error('ISSUER, CLIENT_ID and CLIENT_SECRET are needed')
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test', use: 'sig', alg: 'RS256' }
const part = v => Buffer.from(JSON.stringify(v)).toString('base64url')
const codes = new Map()

function idToken(c) {
  const now = Math.floor(Date.now() / 1000)
  const text = `${part({ alg: 'RS256', kid: 'test', typ: 'JWT' })}.${part({
    iss: ISSUER, aud: CLIENT_ID, sub: `id-of-${c.email}`, iat: now, exp: now + 300, nonce: c.nonce,
    email: c.email, email_verified: c.verified, name: c.email.split('@')[0],
  })}`
  return `${text}.${crypto.sign('sha256', Buffer.from(text), privateKey).toString('base64url')}`
}

/** The client's id and secret: in the form or as Basic, as a provider takes either */
function isClient(req, form) {
  const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? '')
  const [id, secret] = basic ? Buffer.from(basic[1], 'base64').toString().split(':').map(decodeURIComponent) : [form.get('client_id'), form.get('client_secret')]
  return id === CLIENT_ID && secret === CLIENT_SECRET
}

/** A code works once, for the client, address and verifier it was made with */
function redeem(req, form) {
  const c = codes.get(form.get('code'))
  codes.delete(form.get('code'))
  if (!isClient(req, form)) return null
  const challenge = crypto.createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url')
  return c && form.get('grant_type') === 'authorization_code' && form.get('redirect_uri') === c.redirect && challenge === c.challenge ? c : null
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, ISSUER)
  const json = (status, v) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)) }
  if (url.pathname === '/.well-known/openid-configuration') {
    return json(200, {
      issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks`,
      response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'],
      code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
    })
  }
  if (url.pathname === '/jwks') return json(200, { keys: [jwk] })
  if (url.pathname === '/authorize') {
    const q = url.searchParams
    if (q.get('client_id') !== CLIENT_ID || q.get('code_challenge_method') !== 'S256' || !q.get('as')) return json(400, { error: 'invalid_request' })
    const code = crypto.randomBytes(16).toString('hex')
    codes.set(code, { email: q.get('as'), verified: q.get('verified') !== 'false', nonce: q.get('nonce'), challenge: q.get('code_challenge'), redirect: q.get('redirect_uri') })
    const back = new URL(q.get('redirect_uri'))
    back.searchParams.set('code', code)
    back.searchParams.set('state', q.get('state') ?? '')
    res.writeHead(302, { location: back.href })
    return res.end()
  }
  if (url.pathname === '/token' && req.method === 'POST') {
    let body = ''
    for await (const c of req) body += c
    const c = redeem(req, new URLSearchParams(body))
    return c ? json(200, { access_token: crypto.randomBytes(16).toString('hex'), token_type: 'Bearer', expires_in: 300, id_token: idToken(c) }) : json(400, { error: 'invalid_grant' })
  }
  json(404, { error: 'not_found' })
}).listen(Number(PORT), () => console.log(`[oidc-provider] ${ISSUER}`))
process.on('SIGTERM', () => process.exit(0))
