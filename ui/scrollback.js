// Scrolling back in a terminal whose session tmux keeps (services/inner/session.ts, LINES_ON_ASKING). Of much output at
// once tmux sends only the last screen; the lines before it stay with tmux. Once its user scrolls up after such output,
// all its lines are asked for, by a key no keyboard has, and take the place of those that are here. term, ws: ui/terminal.js
const LINES = '\x1b[7701~', SCREEN = '\x1b[7702~'
const ASK_AGAIN_MS = 1000, GIVE_UP_MS = 5000
let mayAsk = false, written = 0, askedAt = -Infinity, waiting = false

/** tmux leaves lines out once about this much waits for the terminal (its TTY_BLOCK_START) */
const much = () => term.cols * term.rows * 8
/** For ui/terminal.js: what came from the shell */
function countOutput(data) { written += data.length }
/** For ui/terminal.js: another connection, whose shell says anew whether it may be asked */
function forgetLines() { mayAsk = false; waiting = false; written = 0 }

function askForLines() {
  const now = Date.now()
  if (!mayAsk || written < much() || now - askedAt < (waiting ? GIVE_UP_MS : ASK_AGAIN_MS)) return
  askedAt = now
  waiting = true
  type(LINES)
}
term.parser.registerOscHandler(7701, coded => {
  if (!coded) { mayAsk = true; return true }
  if (!waiting) return true
  waiting = false
  let text
  // Output of the program got in between: the next scroll asks again
  try { text = new TextDecoder().decode(Uint8Array.from(atob(coded), c => c.charCodeAt(0))) } catch { return true }
  written = 0
  const up = term.buffer.active.baseY - term.buffer.active.viewportY
  // Out with what is here, the lines in, and a screenful after them, so that they are all above it. tmux then draws its screen
  const lines = text.replace(/\n$/, '').split('\n').join('\r\n')
  term.write(`\x1b[m\x1b[r\x1b[H\x1b[2J\x1b[3J${lines}\x1b[m${'\r\n'.repeat(term.rows)}\x1b[H`, () => {
    term.scrollToLine(Math.max(0, term.buffer.active.baseY - up))
    type(SCREEN)
  })
  return true
})
const up = () => { if (term.modes.mouseTrackingMode === 'none') askForLines() }
// With nothing to scroll to here the wheel moves nothing, and no scroll comes of it
term.element.addEventListener('wheel', e => { if (e.deltaY < 0) up() }, { passive: true, capture: true })
// The scroll bar, a finger, Shift+PageUp
term.element.querySelector('.xterm-viewport')?.addEventListener('scroll', () => { if (term.buffer.active.viewportY < term.buffer.active.baseY) up() }, { passive: true })
