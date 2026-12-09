import { describe, it, expect } from 'vitest'
import { inGuest, EXEC_LABEL } from '../../services/guestExec'

describe('inGuest', () => {
  it('names the label', () => expect(EXEC_LABEL).toBe('p9m.exec'))

  it('returns the spec unchanged without a prefix', () => {
    const s = { Cmd: ['ls'], Env: ['A=1'], WorkingDir: '/x', Tty: true }
    expect(inGuest(null, s)).toBe(s)
  })

  it('runs the command through the prefix, with env, directory, TTY and stdin as its arguments', () => {
    expect(inGuest('p9m-vm-exec', {
      Cmd: ['sh', '-c', 'x', 'sh', 'a b'], Env: ['TERM=xterm-256color', 'HOME=/root'], WorkingDir: '/root', Tty: true, AttachStdin: true,
    })).toEqual({
      Cmd: ['p9m-vm-exec', '-t', '-i', '-w', '/root', '-e', 'TERM=xterm-256color', '-e', 'HOME=/root', '--', 'sh', '-c', 'x', 'sh', 'a b'],
      Tty: true, AttachStdin: true,
    })
  })

  it('adds no flags that were not asked for, and keeps the other options', () => {
    expect(inGuest('p9m-vm-exec', { Cmd: ['id'], AttachStdout: true } as never)).toEqual({ Cmd: ['p9m-vm-exec', '--', 'id'], AttachStdout: true })
  })

  it('keeps a command element that starts with a dash after the --', () => {
    expect(inGuest('p9m-vm-exec', { Cmd: ['-n', '--help'] }).Cmd).toEqual(['p9m-vm-exec', '--', '-n', '--help'])
  })
})
