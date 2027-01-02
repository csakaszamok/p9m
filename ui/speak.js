// A terminal that reads aloud what Claude asks, once its user has chosen a voice (this browser remembers it; silent
// until then). The question comes as a notification, OSC 777 "notify;<title>;<text>": the claude-code image sends it
// (images/claude-code-minimal/says). Spoken by the browser itself. term: ui/terminal.js
const voicePick = document.querySelector('[data-term-voice]')
const VOICE_KEY = 'p9m.voice'
const speech = window.speechSynthesis
const chosen = () => { try { return localStorage.getItem(VOICE_KEY) || '' } catch { return '' } }

/** The voices of the browser's own languages first, then the rest by language */
function voices() {
  const mine = navigator.languages.map(l => l.slice(0, 2).toLowerCase())
  const rank = v => { const i = mine.indexOf(v.lang.slice(0, 2).toLowerCase()); return i < 0 ? mine.length : i }
  return speech.getVoices().slice().sort((a, b) => rank(a) - rank(b) || a.lang.localeCompare(b.lang) || a.name.localeCompare(b.name))
}
function listVoices() {
  const all = voices()
  // None on this computer: nothing to choose
  voicePick.hidden = !all.length
  voicePick.replaceChildren(new Option('Questions: silent', ''), ...all.map(v => new Option(`Read aloud: ${v.lang} · ${v.name}`, v.voiceURI)))
  voicePick.value = all.some(v => v.voiceURI === chosen()) ? chosen() : ''
}
function say(text) {
  const voice = speech.getVoices().find(v => v.voiceURI === chosen())
  if (!voice) return
  const u = new SpeechSynthesisUtterance(text)
  u.voice = voice
  u.lang = voice.lang
  speech.cancel()
  speech.speak(u)
}

// After a question Claude's own notification of it follows within seconds: said once
const SAME_MS = 15_000
let saidAt = -Infinity
if (speech) {
  listVoices()
  // Chrome knows them only a moment later
  speech.addEventListener('voiceschanged', listVoices)
  voicePick.addEventListener('change', () => {
    try { localStorage.setItem(VOICE_KEY, voicePick.value) } catch { /* no storage: silent */ }
    speech.cancel()
    // Heard at once, and the browser lets a page speak only after a click
    if (voicePick.value) say('Claude')
    term.focus()
  })
  term.parser.registerOscHandler(777, data => {
    const text = /^notify;[^;]*;(.+)$/s.exec(data)?.[1].slice(0, 400)
    if (!text) return true
    const follows = /^Claude needs your /.test(text) && Date.now() - saidAt < SAME_MS
    saidAt = Date.now()
    if (!follows) say(text)
    return true
  })
  // Who types has heard it
  term.onKey(() => speech.cancel())
  addEventListener('pagehide', () => speech.cancel())
}
