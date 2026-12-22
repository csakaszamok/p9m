// Bringing up a sandbox's claude-code container for the Claude desktop app: woken first if it sleeps. Shared by the
// session chooser (in the background, after the click) and POST /sandboxes/:name/claude-code (each new connection).
import { sandboxService } from './sandbox'
import { executor, systemCaller } from './executor'
import { refreshClaudeCodeKeys } from './sandboxKeys'

/** One bring-up per sandbox, however many ask for it at once */
const bringingUp = new Map<string, Promise<{ note?: string }>>()

/**
 * Wakes the sandbox unless it runs (wake: false for one just created), then starts its container if it is not up.
 * onWoke: this call started the sandbox (for the audit log), told before the container is started.
 * note: what to tell the user though it runs (its new image could not be pulled).
 */
export function claudeCodeUp(name: string, opts: { wake?: boolean; onWoke?: () => void } = {}): Promise<{ note?: string }> {
  let p = bringingUp.get(name)
  if (!p) {
    p = (async () => {
      if (opts.wake !== false && (await sandboxService.getSandbox(systemCaller('wake'), name)).status !== 'running') {
        // 'running': another start had it up by then, this call woke nothing
        if ((await sandboxService.startSandbox(systemCaller('wake'), name)) === 'started') {
          try { opts.onWoke?.() } catch { /* the audit log never gets in the way */ }
        }
      }
      await refreshClaudeCodeKeys(systemCaller('wake'), name)
      // An executor of before the note answers null
      const up = await executor().call(systemCaller('wake'), 'claudeCode.up', { name }) as { note?: unknown } | null | undefined
      return typeof up?.note === 'string' ? { note: up.note } : {}
    })().finally(() => bringingUp.delete(name))
    bringingUp.set(name, p)
  }
  return p
}

/** The last lines of an error (a failed compose up ends with the reason), for the client's last stderr line */
export function errorTail(err: unknown, lines = 5, max = 2000): string {
  const text = err instanceof Error ? err.message : String(err)
  const tail = text.split('\n').map(l => l.trimEnd()).filter(Boolean).slice(-lines).join('\n')
  return (tail.length > max ? tail.slice(-max) : tail) || 'unknown error'
}
