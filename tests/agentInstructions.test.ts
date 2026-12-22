import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { passageOf } from './helpers/passage'

const root = path.join(__dirname, '..')
// Everything that instructs an agent says the same about refused outgoing connections (the CLAUDE.md that a sandbox's
// Claude Code session gets is checked in services/claudeCode.test.ts against the first of these)
const COPIES = ['docs/agent-guide.md', 'docs/agents.md', 'docs/mcp.md', 'plugins/p9m/skills/deploy/SKILL.md', 'images/codex/AGENTS.md']

describe('what an agent is told about refused outgoing connections', () => {
  const first = passageOf(fs.readFileSync(path.join(root, COPIES[0]), 'utf8'))

  it('is the same in every file that instructs an agent', () => {
    expect(first).toContain('http://egress.p9m')
    for (const f of COPIES) expect(passageOf(fs.readFileSync(path.join(root, f), 'utf8')), f).toBe(first)
  })

  it('names the tab, the tools, and what never to do', () => {
    for (const s of ['**Outgoing**', 'get_sandbox_egress', 'request_sandbox_egress', '`refused`', 'Never look for a way round', 'in a loop']) expect(first).toContain(s)
  })

  it('names tools and routes that exist', () => {
    for (const [file, name] of [['routes/sandboxes/[name]/egress/GET.ts', 'get_sandbox_egress'], ['routes/sandboxes/[name]/egress/requests/POST.ts', 'request_sandbox_egress']]) {
      expect(fs.readFileSync(path.join(root, file), 'utf8'), file).toContain(`mcp: { name: '${name}' }`)
    }
  })
})
