import { describe, it, expect, vi } from 'vitest'

// claudeCodeUp's onWoke (sandbox.claude_code.start's woke): only when this call started the sandbox
let answer: 'started' | 'running' = 'started'
vi.mock('../../services/sandbox', () => ({
  sandboxService: {
    getSandbox: vi.fn(async () => ({ status: 'exited' })),
    startSandbox: vi.fn(async () => answer),
  },
}))
const order: string[] = []
vi.mock('../../services/sandboxKeys', () => ({ refreshClaudeCodeKeys: vi.fn(async () => { order.push('keys') }) }))
vi.mock('../../services/executor/claudeCode', () => ({ ensureClaudeCode: vi.fn(async () => { order.push('up'); return {} }) }))
const { claudeCodeUp } = await import('../../services/claudeCodeUp')

describe('claudeCodeUp', () => {
  it('says it woke the sandbox only when its start started it, not when another start had it running by then', async () => {
    const onWoke = vi.fn()
    await claudeCodeUp('p9m-a', { onWoke })
    expect(onWoke).toHaveBeenCalledTimes(1)
    // The keys of expired tokens go before its sshd is there
    expect(order).toEqual(['keys', 'up'])
    answer = 'running'
    await claudeCodeUp('p9m-a', { onWoke })
    expect(onWoke).toHaveBeenCalledTimes(1)
  })

  it('passes a note on; an executor of before the note answers null: none', async () => {
    const { ensureClaudeCode } = await import('../../services/executor/claudeCode')
    for (const [answer, up] of [[{ note: 'allow it' }, { note: 'allow it' }], [{}, {}], [null, {}], [{ note: 5 }, {}]]) {
      vi.mocked(ensureClaudeCode).mockResolvedValueOnce(answer as never)
      expect(await claudeCodeUp('p9m-a')).toEqual(up)
    }
  })
})
