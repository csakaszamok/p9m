import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'

const dir = path.join(process.cwd(), 'images/claude-code-minimal/says')
const has = (() => { try { execFileSync('jq', ['--version']); return true } catch { return false } })()
/** What the hook of the claude-code image answers, without the sequence around it */
const says = (input: unknown): string | null => {
  const out = execFileSync('sh', [path.join(dir, 'p9m-says')], { input: typeof input === 'string' ? input : JSON.stringify(input) }).toString()
  if (!out) return null
  const m = /^\x1b\]777;notify;Claude;([^\x00-\x1f\x7f]+)\x07$/.exec(JSON.parse(out).terminalSequence)
  expect(m, out).not.toBeNull()
  return m![1]
}
const stop = (last_assistant_message: string) => says({ hook_event_name: 'Stop', last_assistant_message })

describe.skipIf(!has)('what Claude asks, for the terminal (p9m-says)', () => {
  it('a message that ends in a question: its last paragraph with one, as plain text', () => {
    expect(stop('Kész.\n\n**Beolvaszthatom** a [279-es](https://x.y) PR-t; mehet?')).toBe('Beolvaszthatom a 279-es PR-t; mehet?')
    expect(stop('Which one?\n\nThe first is faster.')).toBe('Which one?')
  })
  it('nothing for one that asks nothing, or asked only long before its end', () => {
    for (const m of ['Kész, minden zöld.', '', 'Why?\n\nBecause.\n\nDone.\n\nAll green.']) expect(stop(m), m).toBeNull()
  })
  it('the questions of the question window, and the text of a notification', () => {
    expect(says({ hook_event_name: 'PreToolUse', tool_input: { questions: [{ question: 'Melyik szín?' }, { question: 'Mikor?' }] } })).toBe('Melyik szín? Mikor?')
    expect(says({ hook_event_name: 'Notification', message: 'Claude needs your permission' })).toBe('Claude needs your permission')
  })
  it('lets no control character out, and is short', () => {
    expect(stop('a\u001b]52;c;eA==\u0007b?')).toBe('a ]52;c;eA== b?')
    expect(stop(`${'x'.repeat(5000)}?`)).toHaveLength(400)
  })
  it('never fails: Claude goes on', () => {
    for (const i of ['', 'junk', '[]', '{}']) expect(says(i), i).toBeNull()
  })
})

it("the image's settings hold these hooks and nothing else: no rule of the user's Claude Code changes", () => {
  const s = JSON.parse(fs.readFileSync(path.join(dir, '50-p9m.json'), 'utf8'))
  expect([Object.keys(s), Object.keys(s.hooks)]).toEqual([['hooks'], ['Stop', 'PreToolUse', 'Notification']])
})
