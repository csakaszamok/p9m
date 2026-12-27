import { describe, it, expect, afterEach } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { nextVersion, missingMinor, releasedVersions } from '../../../services/local/versions'
import { run } from '../../../services/local/run'

const RELEASED = ['0.28.0', '0.28.2', '0.28.1', '0.29.0', '0.29.3', '0.30.0']

describe('nextVersion', () => {
  it.each([['0.28.0', '0.28.2'], ['0.28.2', '0.29.3'], ['0.29.3', '0.30.0'], ['0.30.0', null]])('from %s: %s', (from, to) => {
    expect(nextVersion(from, RELEASED)).toBe(to)
    expect(missingMinor(from, RELEASED)).toBeNull()
  })
  it('passes over pre-releases and tags that are no version; takes a v', () => {
    expect(nextVersion('0.28.0', ['v0.28.1', '0.28.2-rc1', '0.29.0-preview', 'latest', '0.29', 'egress-0.29.0'])).toBe('0.28.1')
  })
  it('orders by number: 0.9 before 0.10', () => {
    expect(nextVersion('0.8.0', ['0.10.0', '0.9.1', '0.9.10', '0.9.2'])).toBe('0.9.10')
  })
  it('goes on to the next major at its first minor only', () => {
    expect(nextVersion('0.29.0', ['1.0.0', '1.0.1', '1.1.0'])).toBe('1.0.1')
    expect(nextVersion('0.29.0', ['1.1.0'])).toBeNull()
  })
  it('goes from an even one to the next even one: the odd ones are previews', () => {
    expect(nextVersion('0.28.1', ['0.28.1', '0.29.0-preview', '0.29.1-preview', '0.30.0', '0.30.1'])).toBe('0.30.1')
  })
  it('stops at a missing minor, and says so', () => {
    expect(nextVersion('0.28.0', ['0.28.0', '0.32.0'])).toBeNull()
    expect(missingMinor('0.28.0', ['0.28.0', '0.32.0'])).toMatch(/0\.32\.0/)
  })
})

describe('the release list', () => {
  let server: http.Server
  const serve = async (answer: http.RequestListener) => {
    server = http.createServer(answer)
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/releases`
  }
  afterEach(() => { server.closeAllConnections(); server.close() })
  const pages: http.RequestListener = (req, res) => {
    if (req.url === '/releases') res.setHeader('link', `<http://${req.headers.host}/releases?page=2>; rel="next", <http://${req.headers.host}/releases?page=2>; rel="last"`)
    res.end(JSON.stringify(req.url === '/releases'
      ? [{ tag_name: 'v0.29.0' }, { tag_name: 'v0.29.1', draft: true }, { tag_name: 'v0.29.2', prerelease: true }]
      : [{ tag_name: 'v0.28.1' }]))
  }
  const next = async (url: string, installed = '0.28.0') => {
    const out: string[] = [], err: string[] = []
    const code = await run(['next', '--installed', installed], { env: { P9M_RELEASES_URL: url }, out: s => out.push(s), err: s => err.push(s) })
    return { code, out, err: err.join('\n') }
  }
  it('reads all its pages, with a generic User-Agent', async () => {
    const agents: string[] = []
    const url = await serve((req, res) => { agents.push(req.headers['user-agent'] ?? ''); pages(req, res) })
    expect(await releasedVersions(url)).toEqual(['v0.29.0', 'v0.28.1'])
    expect(agents).toEqual(['p9m', 'p9m'])
  })
  it('a next page somewhere else is a fault: a cut list is not read as the whole one', async () => {
    const url = await serve((_q, res) => { res.setHeader('link', '<http://example.invalid/releases?page=2>; rel="next"'); res.end(JSON.stringify([{ tag_name: 'v0.28.0' }])) })
    const r = await next(url)
    expect(r).toMatchObject({ code: 1, out: [] })
    expect(r.err).toContain('example.invalid')
  })
  it('next from an installed pre-release: it counts as its version', async () => {
    const url = await serve(pages)
    expect(await next(url, '0.28.0-rc.1')).toMatchObject({ code: 0, out: ['NEXT=0.28.1'] })
  })
  it('next: NEXT=V, or nothing when up to date', async () => {
    const url = await serve(pages)
    expect(await next(url)).toMatchObject({ code: 0, out: ['NEXT=0.28.1'] })
    expect(await next(url, `0.29.0@sha256:${'a'.repeat(64)}`)).toMatchObject({ code: 0, out: [] })
  })
  it('a missing minor: a text, exit 2', async () => {
    const url = await serve((_q, res) => res.end(JSON.stringify([{ tag_name: 'v0.32.0' }])))
    const r = await next(url)
    expect(r).toMatchObject({ code: 2, out: [] })
    expect(r.err).toContain('0.32.0')
  })
  it.each([
    ['an error', (_q: unknown, res: http.ServerResponse) => { res.statusCode = 403; res.end('{"message":"rate limit"}') }],
    ['no list', (_q: unknown, res: http.ServerResponse) => res.end('{}')],
    ['an empty list', (_q: unknown, res: http.ServerResponse) => res.end('[]')],
  ])('%s is a fault with a text, never "up to date"', async (_name, answer) => {
    const r = await next(await serve(answer))
    expect(r).toMatchObject({ code: 1, out: [] })
    expect(r.err).toMatch(/releases/)
  })
  it('no answer in time is a fault', async () => {
    const url = await serve(() => {})
    await expect(releasedVersions(url, 200)).rejects.toThrow(/did not answer/)
  })
})
