import type { Duplex } from 'node:stream'
import type { TerminalResume } from '../terminalResume'
import { innerDocker, innerStream } from './docker'
import type { Asked } from './wire'

/**
 * A container whose label asks for it keeps what runs in its terminal in tmux: the browser shows it, and closing the tab
 * leaves it running. The next terminal comes back to it, and two at once show the same.
 */
export const KEEP_LABEL = 'p9m.terminal', KEEP = 'tmux'
export const keepsSession = (labels: unknown): boolean => (labels as Record<string, unknown> | null | undefined)?.[KEEP_LABEL] === KEEP

/** Its own server: a user's tmux and their ~/.tmux.conf stay theirs */
const T = 'tmux -u -L p9m'
/** No status line and no alternate screen: it looks as a terminal without tmux, and the browser's scrolling works */
const OPTIONS = [
  'set -g status off', 'set -g history-limit 10000', 'set -g default-terminal tmux-256color', 'set -s escape-time 10',
  'set -g focus-events on', 'set -s set-clipboard on', 'set -g allow-passthrough on', 'set -g window-size latest',
  "set -ga terminal-overrides ',xterm*:smcup@:rmcup@'", "set -sa terminal-features ',xterm*:RGB'",
].join(' \\; ')
/** Lines from before that a terminal coming back gets to scroll to */
const SHOWN_AGAIN = 2000
/**
 * Of much output at once tmux sends its terminal only the last screen, so the lines before it cannot be scrolled to there.
 * tmux has them: the page (ui/scrollback.js) asks for them by the first of these keys, which no keyboard has, and gets
 * them as one sequence of its own (OSC 7701), whole or not at all; by the second it has its screen drawn again. A program
 * on the other screen (vim) has no such lines. The page is told that it may ask by the same sequence, empty.
 */
const ASK_LINES = '\\e[7701~', ASK_SCREEN = '\\e[7702~', KEPT_LINES = 5000
const LINES_ON_ASKING = `${T} source-file - 2>/dev/null <<'P9M' && printf '\\033]7701;\\007'
set -s user-keys[0] "${ASK_LINES}"
set -s user-keys[1] "${ASK_SCREEN}"
bind -n User0 if -F '#{alternate_on}' '' "run-shell -b '{ printf \\"\\\\\\\\033]7701;\\"; ${T} capture-pane -p -e -J -S -${KEPT_LINES} -E -1 -t \\"#{pane_id}\\" | base64 | tr -d \\"\\\\\\\\n\\"; printf \\"\\\\\\\\007\\"; } > \\"#{client_tty}\\"'"
bind -n User1 refresh-client
P9M`

/**
 * For the container shell's script, $s being the shell: into the session, made if there is none. What comes after it runs
 * only where that cannot be: no tmux in the image, or nowhere to put its socket. (The values of r are checked: nothing to quote.)
 */
export function keptScript(r?: TerminalResume): string {
  const first = r ? `cd ${r.dir} 2>/dev/null || cd; $s -l -c 'claude --resume ${r.resume}'; exec $s -l` : 'exec $s -l'
  return `if command -v tmux >/dev/null 2>&1; then
if ${T} has-session -t =p9m 2>/dev/null; then back=1${r ? `; ${T} new-window -t =p9m: "${first}"` : ''}
else back=; ${T} -f /dev/null start-server \\; ${OPTIONS} \\; new-session -d -s p9m "${first}" 2>/dev/null; fi
if ${T} has-session -t =p9m 2>/dev/null; then
if [ -n "$back" ] && [ "$(${T} display -p -t =p9m: '#{history_size}')" -gt 0 ] 2>/dev/null; then
sleep 0.3
${T} capture-pane -p -e -J -S -${SHOWN_AGAIN} -E -1 -t =p9m:
n=$(stty size 2>/dev/null); n=\${n%% *}; while [ "\${n:-24}" -gt 0 ]; do echo; n=$((\${n:-24}-1)); done
fi
${LINES_ON_ASKING}
exec ${T} attach-session -t =p9m
fi
fi`
}

/** A file its container writes to while somebody has it open, at least once every two minutes */
export const HEARTBEAT_LABEL = 'p9m.heartbeat'
const heartbeatOf = (labels: unknown): string | null => {
  const f = (labels as Record<string, unknown> | null | undefined)?.[HEARTBEAT_LABEL]
  // It goes into a script: nothing in it that would need quoting
  return typeof f === 'string' && f.length <= 255 && /^(\/[\w.-]+)+$/.test(f) ? f : null
}

/** Something was written to its screen this lately: an agent at work draws every second, one that waits for its user does not */
const AT_WORK_S = 60
/** The two minutes, and some more for a slow one */
const OPEN_S = 150
/** Its exit code: 2 somebody has it open, 0 something works in its terminal, 1 neither */
export const lookScript = (heartbeat: string | null): string => `now=$(date +%s)
${heartbeat ? `at=$(stat -c %Y ${heartbeat} 2>/dev/null) && [ $((now-at)) -lt ${OPEN_S} ] && exit 2\n` : ''}for at in $(${T} list-windows -a -F '#{window_activity}' 2>/dev/null); do [ $((now-at)) -lt ${AT_WORK_S} ] && exit 0; done; exit 1`

/** So many containers of a sandbox are looked into */
const LOOKED_INTO = 5
const LOOK_MS = 10_000

/** open: somebody has one of its containers open, by its heartbeat; working: something works in a terminal one keeps */
export interface InUse { working: boolean; open: boolean }

/** All that is taken from the sandbox is an exit code */
export async function inUse(asked: Asked): Promise<InUse> {
  const list: unknown = await innerDocker(asked).listContainers({ filters: { status: ['running'] } })
  const look = (Array.isArray(list) ? list : []).flatMap(c => {
    const { Id: id, Labels } = (c ?? {}) as { Id?: unknown; Labels?: unknown }, heartbeat = heartbeatOf(Labels)
    return typeof id === 'string' && /^[0-9a-f]{12,64}$/.test(id) && (heartbeat || keepsSession(Labels)) ? [{ id, heartbeat }] : []
  }).slice(0, LOOKED_INTO)
  let working = false
  for (const { id, heartbeat } of look) {
    const code = await exitCodeIn(asked, id, lookScript(heartbeat))
    if (code === 2) return { working, open: true }
    working ||= code === 0
  }
  return { working, open: false }
}

async function exitCodeIn(asked: Asked, container: string, script: string): Promise<number | null> {
  const docker = innerDocker(asked)
  const { id } = await docker.getContainer(container).exec({ Cmd: ['sh', '-c', script], AttachStdout: true, Tty: true })
  const out = await innerStream(asked).getExec(id).start({ Tty: true }) as unknown as Duplex
  await new Promise<void>(done => {
    const late = setTimeout(() => out.destroy(), LOOK_MS)
    out.on('error', () => {})
    out.once('close', () => { clearTimeout(late); done() })
    out.once('end', () => out.destroy())
    out.resume()
  })
  const { Running, ExitCode } = await docker.getExec(id).inspect()
  return Running ? null : ExitCode
}
