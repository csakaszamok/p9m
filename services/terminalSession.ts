import { StringDecoder } from 'node:string_decoder'
import { executor, systemCaller } from './executor'
import { sandboxService } from './sandbox'
import { primeSablierSession } from './wake'
import { someoneAtTerminal } from './workWatch'
import type { ShellHandle } from './executor/types'
import type { TerminalResume } from './terminalResume'

export interface WsLike {
  send(data: string): void
  close(): void
  on(ev: 'message', f: (d: Buffer | string) => void): void
  on(ev: 'close', f: () => void): void
  /** Whether more is read from the browser */
  pause?(): void
  resume?(): void
  /** Bytes the browser answers by itself */
  ping?(): void
}
export interface TerminalDeps {
  state(name: string): Promise<{ status: string } | null>
  wake(name: string): Promise<void>
  /** As whoever opened the terminal, with their proof: no system task opens a shell */
  openShell(name: string, cols: number, rows: number): Promise<ShellHandle>
  /** The same, in one of the containers in its Docker */
  openContainerShell(name: string, container: string, cols: number, rows: number, resume?: TerminalResume): Promise<ShellHandle>
  keepAlive(name: string): Promise<void>
  keepAliveMs: number
  wakeTimeoutMs: number
  pollMs: number
  /** While nothing is read from the browser its going is not seen: how often it is sent something, which ends a connection nobody has any more */
  pingMs: number
}
/** Shorter than any sensible idle timeout (they go down to seconds): one cheap request through the sandbox router */
export const TERMINAL_KEEPALIVE_MS = 20_000
/** Output waiting to reach the browser above which the shell is paused */
const MAX_BUFFERED = 1024 * 1024
/** Input waiting for a shell that does not read it, above which no more is taken from the browser */
const MAX_TYPED = 2 * 1024 * 1024
const defaults: Omit<TerminalDeps, 'openShell' | 'openContainerShell'> = {
  state: name => executor().call(systemCaller('tcp'), 'sandbox.state', { name }), wake: async n => { await sandboxService.startSandbox(systemCaller('tcp'), n) },
  keepAlive: async n => { await primeSablierSession(n) },
  keepAliveMs: TERMINAL_KEEPALIVE_MS, wakeTimeoutMs: 90_000, pollMs: 1000, pingMs: 15_000,
}

/** One browser terminal: wake the sandbox if needed, then a shell (in the sandbox, or in one of its containers) piped as JSON messages. */
export async function runTerminal(ws: WsLike, name: string, overrides: Partial<TerminalDeps> & Pick<TerminalDeps, 'openShell' | 'openContainerShell'>, container?: string, resume?: TerminalResume): Promise<void> {
  const d = { ...defaults, ...overrides }
  const send = (m: Record<string, unknown>) => { try { ws.send(JSON.stringify(m)) } catch { /* gone */ } }
  let closed = false
  let keepAlive: NodeJS.Timeout | undefined
  let shell: ShellHandle | undefined
  // destroy, not end: end only closes the shell's input, the connection (and the exec) would stay open
  const end = () => { shell?.kill().catch(() => {}); shell?.stream.destroy() }
  someoneAtTerminal(name)
  ws.on('close', () => { closed = true; clearInterval(keepAlive); someoneAtTerminal(name); end() })

  if ((await d.state(name))?.status !== 'running') {
    send({ type: 'status', text: 'waking…' })
    try { await d.wake(name) } catch (err) {
      if ((err as { code?: string }).code === 'LIMIT') {
        send({ type: 'error', text: `${(err as Error).message} Choose one to put to sleep with Wake in its panel.` })
        ws.close()
        return
      }
      if (['HELD', 'LOCKED'].includes(String((err as { code?: string }).code))) {
        send({ type: 'error', text: (err as Error).message })
        ws.close()
        return
      }
      // anything else: the wait below reports a sandbox that does not come up
    }
    const deadline = Date.now() + d.wakeTimeoutMs
    while ((await d.state(name))?.status !== 'running') {
      if (closed) return
      if (Date.now() > deadline) { send({ type: 'error', text: 'The sandbox did not wake up in time: try again' }); ws.close(); return }
      await new Promise(r => setTimeout(r, d.pollMs))
    }
  }
  if (closed) return
  shell = container ? await d.openContainerShell(name, container, 80, 24, resume) : await d.openShell(name, 80, 24)
  if (closed) { end(); return } // the tab went while the shell was opening
  const out = shell.stream
  // The exec stream is a hijacked socket: it errors when the sandbox goes away under it
  out.on('error', () => {
    if (closed) return
    ws.resume?.()
    send({ type: 'error', text: 'The connection to the sandbox was lost' })
    ws.close()
  })
  // Broke before anyone listened: neither its error nor its end comes any more
  if (out.destroyed) {
    send({ type: 'error', text: 'The terminal ended as it was opened: try again' })
    ws.close()
    return
  }
  send({ type: 'status', text: 'connected' })
  // Only HTTP traffic keeps a sandbox awake: while the terminal is open, keep its Sablier session alive
  const ping = () => { d.keepAlive(name).catch(() => {}) }
  ping() // at once: the session may be about to run out
  keepAlive = setInterval(ping, d.keepAliveMs)
  const decoder = new StringDecoder('utf8') // a character split across two chunks stays whole
  // A tab that does not keep up (or a `yes`) must not pile output up in Purgatorium's memory
  const behind = () => ((ws as { bufferedAmount?: number }).bufferedAmount ?? 0) > MAX_BUFFERED
  const resumeWhenDrained = () => {
    if (closed) return
    if (behind()) { setTimeout(resumeWhenDrained, 50); return }
    out.resume()
  }
  out.on('data', (chunk: Buffer) => {
    const text = decoder.write(chunk)
    if (text) send({ type: 'output', data: text })
    if (behind() && !out.isPaused()) { out.pause(); setTimeout(resumeWhenDrained, 50) }
  })
  out.on('end', async () => {
    clearInterval(keepAlive)
    if (closed) return
    readOn() // or the browser's answer to the close below would not be seen
    send({ type: 'exit', code: await shell!.exitCode().catch(() => null) })
    ws.close()
  })
  let held = false, told = false
  const readOn = () => { held = false; ws.resume?.() }
  // However long that takes: a build may read what was pasted behind it only at its end
  const takeMoreWhenRead = (pinged: number) => {
    if (closed || !held) return
    if (out.writableLength <= MAX_TYPED / 2) return readOn()
    const due = Date.now() - pinged >= d.pingMs
    if (due) { try { ws.ping?.() } catch { /* gone */ } }
    setTimeout(takeMoreWhenRead, 50, due ? Date.now() : pinged)
  }
  ws.on('message', raw => {
    let m: { type?: string; data?: unknown; cols?: unknown; rows?: unknown }
    try { m = JSON.parse(raw.toString()) } catch { return }
    if (m.type === 'input' && typeof m.data === 'string' && !out.destroyed && !out.writableEnded) {
      out.write(m.data)
      if (out.writableLength > MAX_TYPED && !held) {
        held = true
        ws.pause?.()
        if (!told) send({ type: 'output', data: '\r\n[What runs here does not read what was pasted yet: the rest waits until it does, and so does what you type]\r\n' })
        told = true
        setTimeout(takeMoreWhenRead, 50, Date.now())
      }
    }
    if (m.type === 'resize' && Number.isInteger(m.cols) && Number.isInteger(m.rows)) shell!.resize(m.cols as number, m.rows as number)
  })
}
