import { describe, it, expect, vi } from 'vitest'
import type { LogEvent } from '../../services/innerTypes'
import { acquireViewer, sseLogStream } from '../../services/sandboxLogs'

const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
const line = (text: string): LogEvent => ({ container: 'web', stream: 'out', line: text, t: '2026-10-02T09:00:00Z' })

/** The executor's events, given one after another; break(): the connection to it is lost */
function source() {
  const queue: Array<LogEvent | 'end' | 'break'> = []
  let wake = () => {}
  const put = (...e: typeof queue) => { queue.push(...e); wake() }
  const events = (async function* () {
    for (;;) {
      const e = queue.shift()
      if (e === undefined) { await new Promise<void>(r => { wake = r }); continue }
      if (e === 'end') return
      if (e === 'break') throw new Error('aborted')
      yield e
    }
  })()
  return { events, put }
}
const whole = (body: ReadableStream<Uint8Array>) => new Response(body).text()

describe('sseLogStream', () => {
  it('gives each event as the stream always had it, and ends with them', async () => {
    const s = source(), stop = vi.fn()
    s.put({ status: 'following', note: 'following' }, line('hello'), { container: 'web', note: 'stopped' }, { note: 'just so' }, { status: 'stopped', note: 'asleep now' }, 'end')
    expect(await whole(sseLogStream({ events: s.events, stop }))).toBe([
      'event: status\ndata: {"status":"following","text":"following"}\n\n',
      'event: line\ndata: {"t":"2026-10-02T09:00:00Z","service":"web","stream":"out","line":"hello"}\n\n',
      'event: stopped\ndata: {"service":"web"}\n\n',
      'event: status\ndata: {"status":"following","text":"just so"}\n\n',
      'event: status\ndata: {"status":"stopped","text":"asleep now"}\n\n',
    ].join(''))
    expect(stop).toHaveBeenCalledTimes(1)
  })
  it('says asleep for one that does not run', async () => {
    const stop = vi.fn()
    expect(await whole(sseLogStream({ events: null, stop }))).toBe('event: status\ndata: {"status":"asleep","text":"asleep — start it to see its logs"}\n\n')
    expect(stop).toHaveBeenCalledTimes(1)
  })
  it('the executor goes away: says that it stopped, so that the page offers to reconnect', async () => {
    const s = source(), stop = vi.fn()
    s.put(line('hello'), 'break')
    expect(await whole(sseLogStream({ events: s.events, stop }))).toContain('event: status\ndata: {"status":"stopped","text":"stopped following: the connection to the sandbox was lost"}')
    expect(stop).toHaveBeenCalledTimes(1)
  })
  it('the viewer goes: stops the events, once; keepalives come meanwhile', async () => {
    const s = source(), stop = vi.fn()
    const reader = sseLogStream({ events: s.events, stop, keepaliveMs: 10 }).getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(': keepalive\n\n')
    await reader.cancel()
    s.put(line('late'), 'break')
    await wait(20)
    expect(stop).toHaveBeenCalledTimes(1)
  })
  it('its viewer may not see them any more: says so and ends; one that ends by itself is not watched on', async () => {
    const s = source(), stop = vi.fn(), unwatch = vi.fn()
    let gone = () => {}
    const body = whole(sseLogStream({ events: s.events, stop, watch: f => { gone = f; return unwatch } }))
    s.put(line('hello'))
    await wait(20)
    gone()
    s.put(line('late'))
    const text = await body
    expect(text).toContain('"line":"hello"')
    expect(text).toMatch(/"status":"stopped","text":"stopped following: your sign-in or your client certificate does not count any more"}\n\n$/)
    expect([stop.mock.calls.length, unwatch.mock.calls.length]).toEqual([1, 1])
    const over = source()
    over.put('end')
    await whole(sseLogStream({ events: over.events, stop, watch: () => unwatch }))
    expect(unwatch).toHaveBeenCalledTimes(2)
  })
  it('a viewer slower than the apps: leaves lines out instead of keeping them all in memory, says how many, and goes on', async () => {
    const s = source()
    const body = sseLogStream({ events: s.events, stop: () => {}, maxQueued: 100_000 })
    s.put(...Array.from({ length: 2000 }, (_, i) => line(`${i} ${'x'.repeat(1000)}`)))
    await wait(50)
    const reader = body.getReader(), dec = new TextDecoder()
    let text = '', next = reader.read()
    const read = async () => { for (;;) { const r = await Promise.race([next, wait(50).then(() => null)]); if (!r || r.done) return; text += dec.decode(r.value); next = reader.read() } }
    await read()
    expect(text.length).toBeLessThan(150_000)
    s.put(line('and on'))
    await read()
    expect(text).toMatch(/[0-9]+ lines left out/)
    expect(text).toContain('and on')
    await reader.cancel()
  })
})

describe('acquireViewer', () => {
  it('lets 5 watch one sandbox at once; a slot comes back once (release is idempotent)', () => {
    const r = Array.from({ length: 5 }, () => acquireViewer('p9m-v'))
    expect(r.every(Boolean)).toBe(true)
    expect(acquireViewer('p9m-v')).toBeNull()
    expect(acquireViewer('p9m-other')).not.toBeNull()
    r[0]!(); r[0]!()
    expect(acquireViewer('p9m-v')).not.toBeNull()
    expect(acquireViewer('p9m-v')).toBeNull()
  })
})
